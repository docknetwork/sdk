import { randomBytes } from 'node:crypto';
import { Oauth2AuthorizationServer, Oauth2ErrorCodes, preAuthorizedCodeGrantIdentifier } from '@openid4vc/oauth2';
import {
  MAX_PROOF_AGE_SECONDS, SKEW_SECONDS,
  WALLET_ATTESTATION_HEADER, WALLET_ATTESTATION_POP_HEADER,
} from './constants.js';
import { hash } from './hash.js';
import { loadKeyPair } from './key.js';
import { preventDpopReplay } from './dpop.js';
import { oauthError } from './oauth-error.js';
import { accessTokenSignerConfig, createSigner } from './signer.js';
import { createVerifyJws } from './verify-jws.js';
import { checkWalletAttestation, preventWalletAttestationReplay } from './wallet-attestation.js';

/** The form body and the DPoP and client attestation headers, as the library parses them. */
function parseRequest(server, { request, body, authorizationServerMetadata }) {
  return server.parseAccessTokenRequest({ request, accessTokenRequest: body, authorizationServerMetadata });
}

/** Only the Pre-Authorized Code grant, for a known offer that expects the Transaction Code it gets. */
async function findOffer(grant, offers) {
  if (grant.grantType !== preAuthorizedCodeGrantIdentifier) {
    throw oauthError(Oauth2ErrorCodes.UnsupportedGrantType, `The grant type '${grant.grantType}' is not supported`);
  }
  const offer = await offers.get(grant.preAuthorizedCode);
  if (!offer) throw oauthError(Oauth2ErrorCodes.InvalidGrant, "Invalid 'pre-authorized_code' provided");
  if (!offer.txCode && grant.txCode !== undefined) {
    throw oauthError(Oauth2ErrorCodes.InvalidRequest, "Request contains 'tx_code' that was not expected");
  }
  return offer;
}

/** The library verifies Wallet Attestation, its PoP, the DPoP proof, the Transaction Code and the offer's expiry; then our own checks. */
async function verifyWallet(server, {
  parsed, grant, offer, request, authorizationServerMetadata, repositories, config, now, walletAttestationConfigured,
}) {
  const verified = await server.verifyPreAuthorizedCodeAccessTokenRequest({
    authorizationServerMetadata,
    grant,
    accessTokenRequest: parsed.accessTokenRequest,
    request,
    expectedPreAuthorizedCode: grant.preAuthorizedCode,
    preAuthorizedCodeExpiresAt: offer.expiresAt,
    expectedTxCode: offer.txCode,
    ...(walletAttestationConfigured && {
      clientAttestation: {
        required: Boolean(config.walletAttestationRequired),
        allowedSkewInSeconds: SKEW_SECONDS,
        expectedClientId: parsed.accessTokenRequest.client_id,
        ...parsed.clientAttestation,
      },
    }),
    dpop: {
      required: true, allowedSigningAlgs: config.walletSigningAlgs, maxProofAgeSeconds: MAX_PROOF_AGE_SECONDS, allowedSkewInSeconds: SKEW_SECONDS, ...parsed.dpop,
    },
    now,
  });
  await preventDpopReplay(request.headers, repositories.jtis);
  if (!verified.clientAttestation) return { dpop: verified.dpop };
  checkWalletAttestation(verified.clientAttestation, config.walletAttestationMaxLifetimeSeconds, config.walletSigningAlgs);
  await preventWalletAttestationReplay(verified.clientAttestation, repositories.jtis);
  return { dpop: verified.dpop, clientId: verified.clientAttestation.clientAttestation.payload.sub };
}

/** Spends the Pre-Authorized Code, only now that every check passed, and opens the issuance session with the offer's credential data. */
async function redeemOffer(preAuthorizedCode, { offers, sessions }) {
  const redeemed = await offers.redeem(preAuthorizedCode);
  if (!redeemed) throw oauthError(Oauth2ErrorCodes.InvalidGrant, 'The pre-authorized code was already used');
  await sessions.create(redeemed.id, redeemed.credentialData);
  return redeemed.id;
}

/**
 * The token endpoint: verifies a Pre-Authorized Code token request (form body, Wallet Attestation and
 * DPoP headers), redeems the code and returns the DPoP-bound access token response body.
 *
 * Every rejection throws `Oauth2ServerErrorResponseError` with `.errorResponse` (body), `.status` and
 * `.headers`; wallet input never causes anything else. Errors thrown by the repositories propagate unchanged.
 *
 * @param {object} context What `createIssuer` built once: config, repositories, signing and metadata.
 * @param {object} options
 * @param {{ headers: Headers, body: Record<string, unknown> }} options.request `body` is the decoded form body.
 * @param {Date} [options.now]
 */
export async function handleTokenRequest({
  config, repositories, trustAnchors, authorizationServerMetadata,
}, { request: { headers: requestHeaders, body }, now = new Date() }) {
  const { issuerUrl } = config;
  const walletAttestationConfigured = config.trustAnchors.walletAttestationProviders !== undefined;
  let headers = requestHeaders;
  if (!walletAttestationConfigured) {
    headers = new Headers(requestHeaders);
    headers.delete(WALLET_ATTESTATION_HEADER);
    headers.delete(WALLET_ATTESTATION_POP_HEADER);
  }
  const callbacks = {
    hash,
    generateRandom: (length) => randomBytes(length),
    verifyJws: createVerifyJws({ trustAnchors: trustAnchors.walletAttestationProviders, now }),
  };
  const server = new Oauth2AuthorizationServer({ callbacks });
  const request = { method: 'POST', url: `${issuerUrl}/token`, headers };

  const parsed = parseRequest(server, { request, body, authorizationServerMetadata });
  const { grant } = parsed;
  const offer = await findOffer(grant, repositories.offers);
  const { dpop, clientId } = await verifyWallet(server, {
    parsed, grant, offer, request, authorizationServerMetadata, repositories, config, now, walletAttestationConfigured,
  });
  const signer = createSigner(await loadKeyPair(repositories.keys, config.accessTokenKeyRef), accessTokenSignerConfig(config.accessTokenKeyRef));
  callbacks.signJws = signer.signJws;
  const offerId = await redeemOffer(grant.preAuthorizedCode, repositories);

  return server.createAccessTokenResponse({
    authorizationServer: issuerUrl,
    audience: issuerUrl,
    subject: offerId,
    clientId,
    expiresInSeconds: config.accessTokenTtlSeconds,
    signer: signer.description,
    dpop: { jwk: dpop.jwk },
    now,
  });
}
