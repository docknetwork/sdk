import { randomBytes, X509Certificate } from 'node:crypto';
import { Oauth2AuthorizationServer } from '@openid4vc/oauth2';
import { Openid4vciIssuer } from '@openid4vc/openid4vci';
import { toDer } from '@owf/x509';
import { buildAuthorizationServerMetadata } from './authorization-server-metadata.js';
import { buildCredentialIssuerMetadata } from './credential-issuer-metadata.js';
import { isObject } from './claim-paths.js';
import { SUPPORTED_CREDENTIAL_FORMATS, SUPPORTED_SIGNING_ALGS } from './constants.js';
import { hash } from './hash.js';
import { checkDecryptionKey, encryptJwe } from './jwe.js';
import { loadKeyPair } from './key.js';
import { accessTokenSignerConfig, checkSigner, createSigner } from './signer.js';

/** @import { Jwk } from '@owf/jose' */
/** @import { SignerConfig } from './signer.js' */
/** @import { KeyRepository } from './create-issuer.js' */

const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 300;
const DEFAULT_NONCE_TTL_SECONDS = 300;
const DEFAULT_WALLET_ATTESTATION_MAX_LIFETIME_SECONDS = 86400;
const DEFAULT_KEY_ATTESTATION_MAX_AGE_SECONDS = 300;
const DEFAULT_MAX_X5C_LENGTH = 10;
/** The CA keys PKIjs can verify certificates with: Node's curve name for EC keys, its key type for the others. */
const PKIJS_SUPPORTED_CA_KEYS = ['rsa', 'rsa-pss', 'prime256v1', 'secp384r1', 'secp521r1'];

/**
 * @typedef {Object} CredentialConfiguration
 * @property {string} format The credential format (OpenID4VCI 1.0 Appendix A); only `dc+sd-jwt` is supported.
 * @property {string} vct
 * @property {Array<{path: Array<string|number|null>, mandatory: (boolean|undefined), display: (Array<{name: (string|undefined), locale: (string|undefined)}>|undefined)}>} [claims]
 *   Claim metadata, OpenID4VCI 1.0 §12.2.4. Non-empty when given. A `path` step is a key, an array index or `null` (every element).
 * @property {Array<CredentialDisplay>} [display] Non-empty when given.
 * @property {number} validitySeconds
 * @property {boolean} [keyAttestationRequired] Needs the `keyAttestation` group; default false.
 * @property {Array<string>} [credential_signing_alg_values_supported] Non-empty list of supported signing algorithms (`SUPPORTED_SIGNING_ALGS`); published as given, omitted when unset.
 */

/**
 * @typedef {Object} CredentialDisplay OpenID4VCI 1.0 §12.2.4 credential display, with the spec's names. Only `name` is required.
 * @property {string} name
 * @property {string} [locale]
 * @property {{uri: string, alt_text: (string|undefined)}} [logo]
 * @property {string} [description]
 * @property {string} [background_color]
 * @property {{uri: string}} [background_image]
 * @property {string} [text_color]
 */

/**
 * @typedef {Object} IssuerConfigInput The raw inputs of one OID4VC issuer; everything a wallet discovers is built from them.
 * @property {string} issuerUrl Trailing slashes are dropped.
 * @property {SignerConfig} [metadataSigner] When given, the issuer metadata is signed with it and served signed.
 * @property {string} accessTokenKeyRef Key Reference of the key that signs access tokens, with a supported signing algorithm. Its public key is published in `jwks`.
 * @property {number} [batchSize]
 * @property {number} [accessTokenTtlSeconds] Default 300.
 * @property {number} [nonceTtlSeconds] Default 300.
 * @property {{keyRef: string, required: boolean}} [credentialRequestEncryption] Whether credential requests may
 *   (`required: false`) or must be encrypted; unset: they cannot be. The metadata publishes the key under its `kid`.
 * @property {{required: boolean}} [credentialResponseEncryption] Whether credential responses may or must be encrypted; unset: they
 *   cannot be. Needs `credentialRequestEncryption`, and `required` needs it required (OpenID4VCI 1.0 §8.2).
 * @property {Array<string>} [walletSigningAlgs] The algorithms wallets and their providers may sign with: DPoP proofs, Wallet Attestations
 *   and their PoPs, credential proofs and Key Attestations. Advertised in the metadata and enforced. Non-empty list of
 *   `SUPPORTED_SIGNING_ALGS`; default all of them.
 * @property {boolean} [enforceHaipX5cRules] Refuse an `x5c` that contains one of the Trust Anchors it is checked against, as HAIP
 *   requires; default false. Applies to the issuer's own `x5c` signers, Wallet Attestations and Key Attestations alike.
 * @property {number} [maxX5cLength] The most certificates an `x5c` list may hold, the signer's included; default 10.
 *   Applies to the issuer's own `x5c` signers, Wallet Attestations and Key Attestations alike.
 * @property {Array<string>} [issuerTrustAnchors] Needed for an `x5c` metadata signer, and by every Credential Offer,
 *   whose `x5c` credential signer is checked against these Trust Anchors.
 * @property {{trustAnchors: Array<string>, required: (boolean|undefined), maxLifetimeSeconds: (number|undefined)}} [walletAttestation]
 *   The Trust Anchors of wallet providers; `required` rejects token requests without a Wallet Attestation (default false);
 *   `maxLifetimeSeconds` is the longest Wallet Attestation lifetime accepted (default 86400). Without the group, Wallet
 *   Attestation headers are ignored and the access token has no `client_id`.
 * @property {{trustAnchors: Array<string>, maxAgeSeconds: (number|undefined)}} [keyAttestation] The Trust Anchors of Key
 *   Attestations; `maxAgeSeconds` is the oldest Key Attestation accepted (default 300).
 * @property {Array<{name: (string|undefined), locale: (string|undefined), logo: ({uri: string, alt_text: (string|undefined)}|undefined)}>} [display] Issuer display,
 *   OpenID4VCI 1.0 §12.2.2, with the spec's names. Non-empty when given.
 * @property {Object<string, CredentialConfiguration>} credentialConfigurations
 */

/**
 * @typedef {Object} IssuerConfig What `createIssuerConfig` returns and `createIssuer` loads: plain JSON, safe to store as one
 *   document. It has every `IssuerConfigInput` field and these derived ones.
 * @property {object} authorizationServerMetadata
 * @property {object} issuerMetadata
 * @property {string} [signedIssuerMetadata] Only with a `metadataSigner`.
 * @property {{keys: Array<Jwk>}} jwks The published JWKS: the public key of `accessTokenKeyRef` as a JWK, with its `kid`, `alg` and `use`.
 */

const checkIssuerUrl = (value) => {
  let url;
  try { url = new URL(value); } catch { throw new Error('issuerUrl must be a valid URL'); }
  if (url.search || url.hash) throw new Error('issuerUrl must not have a query or fragment');
};

const checkTrustAnchors = (anchors, name) => {
  if (!Array.isArray(anchors) || anchors.length === 0) throw new Error(`${name} must be a non-empty list`);
  anchors.forEach((pem) => {
    let cert;
    try { cert = new X509Certificate(toDer(pem)); } catch { throw new Error(`${name} has an entry that is not a parsable certificate`); }
    if (!cert.ca) throw new Error(`${name} has an entry that is not a CA certificate`);
    const { asymmetricKeyType, asymmetricKeyDetails } = cert.publicKey;
    if (!PKIJS_SUPPORTED_CA_KEYS.includes(asymmetricKeyDetails.namedCurve ?? asymmetricKeyType)) throw new Error(`${name} has a CA certificate whose key is not one of ${PKIJS_SUPPORTED_CA_KEYS.join(', ')}`);
  });
};

const checkPositiveInteger = (value, name) => {
  if (!(Number.isInteger(value) && value > 0)) throw new Error(`${name} must be a positive integer`);
};

const checkEncryption = ({ credentialRequestEncryption: req, credentialResponseEncryption: res }) => {
  if (res && !req) throw new Error('credentialResponseEncryption requires credentialRequestEncryption');
  if (res?.required && !req.required) throw new Error('credentialResponseEncryption.required requires credentialRequestEncryption.required');
};

const checkList = (list, what, checkEntry) => {
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${what} must be a non-empty list`);
  list.forEach((entry) => {
    if (!isObject(entry)) throw new Error(`${what} has an entry that is not an object`);
    checkEntry(entry);
  });
};

const checkHasUri = (image, what) => {
  if (image?.uri === undefined) throw new Error(`${what}.uri is required`);
};

const checkClaim = (claim) => {
  if (!Array.isArray(claim.path) || claim.path.length === 0
    || !claim.path.every((p) => (typeof p === 'string' && p !== '') || (Number.isInteger(p) && p >= 0) || p === null)) {
    throw new Error('claims.path must be a non-empty list of non-empty strings, non-negative integers or null');
  }
  if (claim.mandatory !== undefined && typeof claim.mandatory !== 'boolean') throw new Error('claims.mandatory must be a boolean');
  if (claim.display !== undefined) {
    checkList(claim.display, 'claims.display', (d) => ['name', 'locale'].forEach((key) => {
      if (d[key] !== undefined && typeof d[key] !== 'string') throw new Error(`claims.display.${key} must be a string`);
    }));
  }
};

const checkAlgs = (algs, name) => {
  if (!(Array.isArray(algs) && algs.length > 0 && algs.every((a) => SUPPORTED_SIGNING_ALGS.includes(a)))) {
    throw new Error(`${name} must be a non-empty list of ${SUPPORTED_SIGNING_ALGS.join(', ')}`);
  }
};

const checkCredentialConfiguration = (id, c) => {
  try {
    if (!SUPPORTED_CREDENTIAL_FORMATS.includes(c?.format)) throw new Error(`format must be one of ${SUPPORTED_CREDENTIAL_FORMATS.join(', ')}`);
    if (typeof c.vct !== 'string' || c.vct === '') throw new Error('vct must be a non-empty string');
    checkPositiveInteger(c.validitySeconds, 'validitySeconds');
    if (c.display !== undefined) {
      checkList(c.display, 'display', (d) => {
        if (d.logo !== undefined) checkHasUri(d.logo, 'display.logo');
        if (d.background_image !== undefined) checkHasUri(d.background_image, 'display.background_image');
      });
    }
    if (c.claims !== undefined) checkList(c.claims, 'claims', checkClaim);
    if (c.credential_signing_alg_values_supported !== undefined) checkAlgs(c.credential_signing_alg_values_supported, 'credential_signing_alg_values_supported');
  } catch (e) {
    throw new Error(`credential configuration "${id}": ${e.message}`);
  }
};

const checkWalletAttestationSettings = (settings) => {
  checkTrustAnchors(settings?.trustAnchors, 'walletAttestation.trustAnchors');
  checkPositiveInteger(settings.maxLifetimeSeconds, 'walletAttestation.maxLifetimeSeconds');
};

const checkKeyAttestationSettings = (settings) => {
  checkTrustAnchors(settings?.trustAnchors, 'keyAttestation.trustAnchors');
  checkPositiveInteger(settings.maxAgeSeconds, 'keyAttestation.maxAgeSeconds');
};

const checkKeyAttestationPolicy = (config, entries) => {
  const required = entries.filter(([, c]) => c.keyAttestationRequired).map(([id]) => id);
  if (required.length && !config.keyAttestation) {
    throw new Error(`credential configuration "${required[0]}" requires Key Attestation, so keyAttestation must be set`);
  }
  const unattested = entries.filter(([, c]) => !c.keyAttestationRequired).map(([id]) => `"${id}"`);
  if (config.batchSize !== undefined && unattested.length) {
    throw new Error(`batchSize needs keyAttestationRequired on every credential configuration; missing on ${unattested.join(', ')}`);
  }
};

const applyConfigDefaults = ({
  enforceHaipX5cRules = false,
  maxX5cLength = DEFAULT_MAX_X5C_LENGTH,
  accessTokenTtlSeconds = DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  nonceTtlSeconds = DEFAULT_NONCE_TTL_SECONDS,
  walletSigningAlgs = SUPPORTED_SIGNING_ALGS,
  walletAttestation,
  keyAttestation,
  ...input
}) => {
  const { required = false, maxLifetimeSeconds = DEFAULT_WALLET_ATTESTATION_MAX_LIFETIME_SECONDS } = walletAttestation ?? {};
  const { maxAgeSeconds = DEFAULT_KEY_ATTESTATION_MAX_AGE_SECONDS } = keyAttestation ?? {};
  return {
    ...input,
    enforceHaipX5cRules,
    maxX5cLength,
    accessTokenTtlSeconds,
    nonceTtlSeconds,
    walletSigningAlgs,
    walletAttestation: walletAttestation && { ...walletAttestation, required, maxLifetimeSeconds },
    keyAttestation: keyAttestation && { ...keyAttestation, maxAgeSeconds },
  };
};

/**
 * Checks the static facts of an issuer config, once, when it is saved. Time-dependent and wallet-dependent
 * checks stay per request; the keys are checked as `createIssuerConfig` loads them.
 *
 * @param {IssuerConfigInput} config With its defaults applied.
 * @throws {Error} with one message naming the first failed check
 */
function checkIssuerConfig(config) {
  const {
    issuerUrl, issuerTrustAnchors, walletSigningAlgs, accessTokenTtlSeconds, nonceTtlSeconds, batchSize,
  } = config;
  checkIssuerUrl(issuerUrl);
  if (issuerTrustAnchors !== undefined) checkTrustAnchors(issuerTrustAnchors, 'issuerTrustAnchors');
  if (config.walletAttestation !== undefined) checkWalletAttestationSettings(config.walletAttestation);
  if (config.keyAttestation !== undefined) checkKeyAttestationSettings(config.keyAttestation);
  checkAlgs(walletSigningAlgs, 'walletSigningAlgs');
  checkPositiveInteger(accessTokenTtlSeconds, 'accessTokenTtlSeconds');
  checkPositiveInteger(nonceTtlSeconds, 'nonceTtlSeconds');
  checkPositiveInteger(config.maxX5cLength, 'maxX5cLength');
  if (batchSize !== undefined && !(Number.isInteger(batchSize) && batchSize >= 2)) {
    throw new Error('batchSize must be an integer of at least 2 (or unset)');
  }
  checkEncryption(config);
  if (config.display !== undefined) {
    checkList(config.display, 'display', (d) => {
      if (d.logo !== undefined) checkHasUri(d.logo, 'display.logo');
    });
  }
  const entries = Object.entries(config.credentialConfigurations ?? {});
  if (entries.length === 0) throw new Error('credentialConfigurations must not be empty');
  entries.forEach(([id, c]) => checkCredentialConfiguration(id, c));
  checkKeyAttestationPolicy(config, entries);
}

/**
 * Saves an issuer: runs every check, then derives what does not change between loads (both metadata
 * documents, which the library validates as it builds them, and the JWKS) and signs the issuer metadata
 * when signing is on. To edit a config, change its input fields and run this again; it replaces every derived field.
 *
 * @param {IssuerConfigInput} input
 * @param {object} options
 * @param {KeyRepository} options.keyRepository The Key Repository; every key the input names must be in it.
 * @param {Date} [options.now] Time to validate the signer chains at, defaults to the current time.
 * @returns {Promise<IssuerConfig>}
 * @throws {Error} `Invalid issuer config: ` and a message naming the first failed check
 */
export async function createIssuerConfig(input, { keyRepository, now = new Date() }) {
  try {
    if (!isObject(input)) throw new Error('the issuer input config must be an object');
    const config = applyConfigDefaults(input);
    checkIssuerConfig(config);
    config.issuerUrl = config.issuerUrl.replace(/\/+$/, '');
    let metadataSigner;
    if (config.metadataSigner !== undefined) {
      const key = await loadKeyPair(keyRepository, config.metadataSigner?.keyRef);
      await checkSigner(key, config.metadataSigner, {
        trustAnchors: config.issuerTrustAnchors, enforceHaipX5cRules: config.enforceHaipX5cRules, maxX5cLength: config.maxX5cLength, now,
      });
      metadataSigner = createSigner(key, config.metadataSigner);
    }
    const accessTokenConfig = accessTokenSignerConfig(config.accessTokenKeyRef);
    const accessTokenKey = await loadKeyPair(keyRepository, config.accessTokenKeyRef);
    await checkSigner(accessTokenKey, accessTokenConfig);
    let requestEncryptionKey;
    if (config.credentialRequestEncryption) {
      requestEncryptionKey = await loadKeyPair(keyRepository, config.credentialRequestEncryption.keyRef);
      await checkDecryptionKey(requestEncryptionKey);
    }

    const callbacks = {
      signJws: metadataSigner?.signJws,
      hash,
      encryptJwe,
      generateRandom: (length) => randomBytes(length),
    };
    const openid4vciIssuer = new Openid4vciIssuer({ callbacks });
    const issuerMetadata = buildCredentialIssuerMetadata(config, openid4vciIssuer, {
      requestEncryptionKey,
    });
    return {
      ...config,
      authorizationServerMetadata: buildAuthorizationServerMetadata(config, new Oauth2AuthorizationServer({ callbacks })),
      issuerMetadata,
      signedIssuerMetadata: metadataSigner && await openid4vciIssuer.createSignedCredentialIssuerMetadataJwt({
        credentialIssuerMetadata: issuerMetadata,
        signer: metadataSigner.description,
      }),
      jwks: { keys: [createSigner(accessTokenKey, accessTokenConfig).description.publicJwk] },
    };
  } catch (e) {
    throw new Error(`Invalid issuer config: ${e.message}`, { cause: e });
  }
}
