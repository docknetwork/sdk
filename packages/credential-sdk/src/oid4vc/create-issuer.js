import { randomBytes } from 'node:crypto';
import { Openid4vciIssuer } from '@openid4vc/openid4vci';
import { preAuthorizedCodeGrantIdentifier } from '@openid4vc/oauth2';
import { validateClaimPaths } from './claim-paths.js';
import { toLibraryIssuerMetadataResult } from './credential-issuer-metadata.js';
import { handleCredentialRequest } from './handle-credential-request.js';
import { handleNonceRequest } from './handle-nonce-request.js';
import { handleTokenRequest } from './handle-token-request.js';
import { hash } from './hash.js';
import { encryptJwe } from './jwe.js';
import { loadKeyPair } from './key.js';
import { checkSigner } from './signer.js';
import { parseTrustAnchors } from './verify-x5c-chain.js';

/** @import { Jwk } from '@owf/jose' */
/** @import { IssuerConfig } from './issuer-config.js' */
/** @import { ClaimPath } from './claim-paths.js' */
/** @import { SignerConfig } from './signer.js' */

/**
 * @typedef {{get: function(string): Promise<Jwk|undefined>}} KeyRepository
 *   By Key Reference: the private key as a JWK (the only format read today), or `undefined` when there is no such key.
 */
/**
 * @typedef {{register: function({jti: string, expiresAt: Date, kind: string}): Promise<boolean>}} JtiRepository
 *   `kind` is `'dpop'` or `'client-attestation-pop'`. `false` (already seen) rejects.
 */
/**
 * @typedef {{credentialConfigurationId: string, claims: Object<string, *>, selectivelyDisclosable: Array<ClaimPath>, credentialSigner: SignerConfig}} CredentialData
 *   What an issuance session issues: the offered credential configuration, its claims and its `x5c` credential signer config.
 */
/**
 * @typedef {{get: function(string): Promise<{expiresAt: (Date|undefined), txCode: (string|undefined)}|undefined>, redeem: function(string): Promise<{id: string, credentialData: CredentialData}|undefined>}} OfferRepository
 *   By Pre-Authorized Code. `get`: `undefined` rejects with `invalid_grant`; `expiresAt` is unset for an offer that never
 *   expires; `txCode` is set only for offers with a Transaction Code. `redeem`: the offer id and the Credential Data the offer was
 *   created with to exactly one caller, `undefined` to the rest (`invalid_grant`).
 */
/**
 * @typedef {{create: function(string, CredentialData): Promise<void>, get: function(string): Promise<CredentialData|undefined>, spend: function(string): Promise<boolean>}} SessionRepository
 *   `create`: the token endpoint opens a session under the redeemed offer's id with the Credential Data `redeem` returned.
 *   `get`: that Credential Data; `undefined` rejects with `invalid_token` (401). A Credential Request naming another configuration
 *   rejects with `insufficient_scope` (403).
 *   `spend`: `true` to exactly one caller (else `invalid_token`).
 */
/**
 * @typedef {{issue: function({cNonce: string, expiresAt: Date}): Promise<void>, get: function(string): Promise<{expiresAt: Date}|undefined>, spend: function(string): Promise<boolean>}} NonceRepository
 *   `issue` records a fresh `c_nonce`. `get`: `undefined` (or an expired nonce) rejects with `invalid_nonce`.
 *   `spend`: `true` to exactly one caller (else `invalid_nonce`).
 */
/**
 * @typedef {{offers: OfferRepository, sessions: SessionRepository, nonces: NonceRepository, keys: KeyRepository, jtis: JtiRepository}} IssuerRepositories
 *   One repository per concern. Every method is async; errors they throw propagate unchanged.
 */

/**
 * Loads a saved issuer config into an issuer object: parses the trust anchors, re-assembles the library's
 * metadata input from the stored documents and builds the handlers. Synchronous: no checks, no signing and
 * no key reads; keys are fetched from `repositories.keys` only when a handler needs one. It trusts its input,
 * which comes from `createIssuerConfig`. The caller owns the object's lifetime; nothing is cached here.
 *
 * @param {IssuerConfig} config
 * @param {object} options
 * @param {IssuerRepositories} options.repositories Errors they throw propagate unchanged.
 */
export function createIssuer(config, { repositories }) {
  const { authorizationServerMetadata, issuerMetadata } = config;

  const openid4vciIssuer = new Openid4vciIssuer({
    callbacks: { hash, encryptJwe, generateRandom: (length) => randomBytes(length) },
  });
  const libraryIssuerMetadata = toLibraryIssuerMetadataResult(
    issuerMetadata,
    authorizationServerMetadata,
    openid4vciIssuer.getKnownCredentialConfigurationsSupported(issuerMetadata),
  );

  const context = {
    config,
    repositories,
    trustAnchors: {
      walletAttestation: parseTrustAnchors(config.walletAttestation?.trustAnchors ?? []),
      keyAttestation: parseTrustAnchors(config.keyAttestation?.trustAnchors ?? []),
    },
    authorizationServerMetadata,
    libraryIssuerMetadata,
    jwks: config.jwks,
  };

  return {
    authorizationServerMetadata,
    issuerMetadata,
    signedIssuerMetadata: config.signedIssuerMetadata,
    jwks: config.jwks,

    /**
     * A Credential Offer for one credential configuration, with a Pre-Authorized Code grant. Checks the
     * configuration, `claims`, the Claim paths and the credential signer (key in the Key Repository and matching its leaf,
     * chain validating against `issuerTrustAnchors`, algorithm in the configuration's `credential_signing_alg_values_supported` when set) before anything is stored, and rejects with a plain `Error` naming the failed check.
     * @param {object} options
     * @param {string} options.credentialConfigurationId
     * @param {string} [options.preAuthorizedCode] Generated when omitted; store the offer under the code in the returned
     *   `credentialOfferObject.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code']['pre-authorized_code']`.
     * @param {object} [options.txCode] Transaction Code description to put in the grant.
     * @param {string} [options.txCode.input_mode] `'numeric'` or `'text'`.
     * @param {number} [options.txCode.length]
     * @param {string} [options.txCode.description]
     * @param {string} [options.credentialOfferUri] Where the offer is served; when set, the offer is by reference.
     * @param {Object<string, *>} options.claims The credential's claims, to be stored with the offer.
     * @param {Array<ClaimPath>} [options.selectivelyDisclosable] Claim paths the Holder may withhold; none when omitted.
     * @param {SignerConfig} options.credentialSigner Signs this offer's credentials; `x5c` only.
     * @param {Date} [options.now] Time to validate the signer chain at, defaults to the current time.
     * @returns {Promise<object>}
     */
    createCredentialOffer: async ({
      credentialConfigurationId, preAuthorizedCode, txCode, credentialOfferUri, claims, selectivelyDisclosable = [], credentialSigner, now = new Date(),
    }) => {
      validateClaimPaths(claims, selectivelyDisclosable);
      if (credentialSigner?.kind !== 'x5c') throw new Error('credentialSigner must be an x5c signer');
      const keyPair = await loadKeyPair(repositories.keys, credentialSigner.keyRef);
      await checkSigner(keyPair, credentialSigner, {
        trustAnchors: config.issuerTrustAnchors, enforceHaipX5cRules: config.enforceHaipX5cRules, maxX5cLength: config.maxX5cLength, now,
      });
      const advertised = issuerMetadata.credential_configurations_supported[credentialConfigurationId]?.credential_signing_alg_values_supported;
      const { alg } = keyPair;
      if (advertised && !advertised.includes(alg)) {
        throw new Error(`credential configuration "${credentialConfigurationId}" advertises ${advertised.join(', ')}; the signer's private key "${credentialSigner.keyRef}" signs with ${alg}`);
      }
      return openid4vciIssuer.createCredentialOffer({
        issuerMetadata: libraryIssuerMetadata,
        credentialConfigurationIds: [credentialConfigurationId],
        grants: {
          [preAuthorizedCodeGrantIdentifier]: { 'pre-authorized_code': preAuthorizedCode, ...(txCode && { tx_code: txCode }) },
        },
        credentialOfferUri,
      });
    },

    /**
     * @param {object} options
     * @param {{headers: Headers, body: Object<string, *>}} options.request
     * @param {Date} [options.now]
     */
    handleTokenRequest: ({ request, now }) => handleTokenRequest(context, { request, now }),

    /**
     * @param {object} [options]
     * @param {Date} [options.now]
     */
    handleNonceRequest: ({ now } = {}) => handleNonceRequest(context, { now }),

    /**
     * @param {object} options
     * @param {{headers: Headers, body: (string|Object<string, *>)}} options.request
     * @param {Date} [options.now]
     */
    handleCredentialRequest: ({ request, now }) => handleCredentialRequest(context, { request, now }),
  };
}
