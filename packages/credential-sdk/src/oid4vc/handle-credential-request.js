import { randomBytes } from 'node:crypto';
import { decodeJwt } from 'jose';
import { CommonMediaTypes } from '@owf/identity-common';
import {
  Oauth2ErrorCodes, Oauth2ResourceServer, Oauth2ResourceUnauthorizedError, SupportedAuthenticationScheme,
} from '@openid4vc/oauth2';
import { Openid4vciIssuer } from '@openid4vc/openid4vci';
import { MAX_PROOF_AGE_SECONDS, SKEW_SECONDS } from './constants.js';
import { preventDpopReplay } from './dpop.js';
import { hash } from './hash.js';
import { checkEncryptionJwk, createDecrypter, encryptJwe } from './jwe.js';
import { loadKeyPair } from './key.js';
import { mintSdJwtVc } from './mint-sd-jwt-vc.js';
import { checkKeyAttestation, withAttestedKeys } from './key-attestation.js';
import { oauthError } from './oauth-error.js';
import { createSigner } from './signer.js';
import { createVerifyJws } from './verify-jws.js';

/**
 * Access token (pinned key, via `getJwks`; never the token's own header or a fetch) + DPoP.
 * RFC 6750 §3.1: a request that did not try `DPoP` gets the challenge alone, with no error.
 */
async function verifyAccessToken(callbacks, {
  config, request, authorizationServerMetadata, repositories, now,
}) {
  let tokenPayload;
  try {
    ({ tokenPayload } = await new Oauth2ResourceServer({ callbacks }).verifyResourceRequest({
      request,
      resourceServer: config.issuerUrl,
      authorizationServers: [{ ...authorizationServerMetadata, jwks_uri: `${config.issuerUrl}/jwks` }],
      allowedAuthenticationSchemes: [SupportedAuthenticationScheme.DPoP],
      allowedSkewInSeconds: SKEW_SECONDS,
      dpop: { allowedSigningAlgs: config.walletSigningAlgs, maxProofAgeSeconds: MAX_PROOF_AGE_SECONDS, allowedSkewInSeconds: SKEW_SECONDS },
      now,
    }));
  } catch (error) {
    if (!(error instanceof Oauth2ResourceUnauthorizedError)) throw error;
    if (request.headers.get('Authorization')?.split(' ')[0].toLowerCase() !== 'dpop') {
      throw oauthError(undefined, 'The request has no DPoP access token', { status: 401, scheme: SupportedAuthenticationScheme.DPoP, cause: error });
    }
    const [header] = error.wwwAuthenticateHeaders;
    throw oauthError(header?.error ?? Oauth2ErrorCodes.InvalidToken, header?.error_description ?? 'Invalid access token', {
      status: 401, scheme: SupportedAuthenticationScheme.DPoP, cause: error,
    });
  }
  await preventDpopReplay(request.headers, repositories.jtis, { status: 401, scheme: SupportedAuthenticationScheme.DPoP });
  const { sub: subject, client_id: clientId } = tokenPayload;
  if (typeof subject !== 'string' || (clientId !== undefined && typeof clientId !== 'string')) {
    throw oauthError(Oauth2ErrorCodes.InvalidToken, 'Access token has an invalid sub or client_id', { status: 401, scheme: SupportedAuthenticationScheme.DPoP });
  }
  return { subject, clientId };
}

/** The body, a compact JWE or a JSON object, as the library parses it. */
async function parseRequest(openid4vciIssuer, body, libraryIssuerMetadata) {
  const isJsonObject = typeof body === 'object' && body !== null && !Array.isArray(body);
  if (!isJsonObject && !(typeof body === 'string' && body.split('.').length === 5)) {
    throw oauthError(Oauth2ErrorCodes.InvalidCredentialRequest, 'The request body is neither a JSON object nor a compact JWE');
  }
  try {
    return await openid4vciIssuer.parseCredentialRequest({
      credentialRequest: body,
      contentType: typeof body === 'string' ? CommonMediaTypes.Jwt : CommonMediaTypes.Json,
      issuerMetadata: libraryIssuerMetadata,
    });
  } catch (e) {
    if (e.cause?.issues?.some(({ path }) => path[0] === 'proofs')) {
      throw oauthError(Oauth2ErrorCodes.InvalidProof, e.errorResponse?.error_description ?? 'Invalid proof');
    }
    throw e;
  }
}

/** One of our configurations, exactly one `jwt` proof. The token response issues no credential identifiers, so every one is unknown. */
function checkRequestShape(parsed, config) {
  const raw = parsed.credentialRequest;
  if (raw.credential_identifier) throw oauthError(Oauth2ErrorCodes.UnknownCredentialIdentifier, 'Unknown credential_identifier');
  if (raw.credential_configuration_id === undefined) throw oauthError(Oauth2ErrorCodes.InvalidCredentialRequest, 'credential_configuration_id is required');
  if (!Object.hasOwn(config.credentialConfigurations, parsed.credentialConfigurationId)) {
    throw oauthError(Oauth2ErrorCodes.UnknownCredentialConfiguration, 'Unknown credential_configuration_id');
  }
  const jwts = parsed.proofs?.jwt;
  if (Object.keys(parsed.proofs ?? {}).length !== 1 || jwts?.length !== 1) throw oauthError(Oauth2ErrorCodes.InvalidProof, 'Exactly one jwt proof is required');
}

/** The (still unverified) `nonce` of a proof. */
function proofNonce(jwt) {
  try {
    return decodeJwt(jwt).nonce;
  } catch (error) {
    throw oauthError(Oauth2ErrorCodes.InvalidProof, 'Proof is not a valid jwt', { scheme: SupportedAuthenticationScheme.DPoP, cause: error });
  }
}

/** The proof's `nonce` must be a live `c_nonce` this issuer issued. */
async function checkNonce(cNonce, nonces, now) {
  const entry = typeof cNonce === 'string' ? await nonces.get(cNonce) : undefined;
  if (!entry || entry.expiresAt.getTime() <= now.getTime()) throw oauthError(Oauth2ErrorCodes.InvalidNonce, 'Unknown or expired c_nonce');
}

/**
 * The library verifies the proof, its Key Attestation and the nonce; everything it throws is a bad proof, so `invalid_proof`.
 * The nonce's expiry is not passed: `checkNonce` already checked it at the same `now`.
 */
async function verifyProof(openid4vciIssuer, {
  jwt, clientId, cNonce, parsed, libraryIssuerMetadata, now,
}) {
  try {
    return await openid4vciIssuer.verifyCredentialRequestJwtProof({
      jwt,
      clientId,
      now,
      allowedSkewInSeconds: SKEW_SECONDS,
      expectedNonce: cNonce,
      keyAttestationsRequired: parsed.credentialConfiguration?.proof_types_supported?.jwt?.key_attestations_required,
      issuerMetadata: libraryIssuerMetadata,
    });
  } catch (e) {
    throw oauthError(Oauth2ErrorCodes.InvalidProof, e.errorResponse?.error_description ?? 'Invalid proof', { cause: e });
  }
}

/** Spends the `c_nonce` and the session, only now that every check passed; a lost race answers like an unknown value. */
async function spend({ nonces, sessions }, cNonce, subject) {
  if (!await nonces.spend(cNonce)) throw oauthError(Oauth2ErrorCodes.InvalidNonce, 'The c_nonce was already used');
  if (!await sessions.spend(subject)) throw oauthError(Oauth2ErrorCodes.InvalidToken, 'The session was already used', { status: 401, scheme: SupportedAuthenticationScheme.DPoP });
}

/**
 * The credential endpoint: verifies a credential request (access token + DPoP, JSON or JWE body, `jwt`
 * proof with Key Attestation and `c_nonce`), spends the `c_nonce` and the session, mints one SD-JWT VC
 * per attested key and returns the response: a compact JWE string when the request asked for an encrypted
 * response, otherwise the response object. Encryption follows the config: the library refuses a request that
 * breaks the advertised encryption with `invalid_encryption_parameters`.
 *
 * Every rejection throws `Oauth2ServerErrorResponseError` with `.errorResponse` (body), `.status` and
 * `.headers`; wallet input never causes anything else. Errors thrown by the repositories propagate unchanged.
 *
 * @param {object} context What `createIssuer` built once: config, repositories, keys, trust anchors and metadata.
 * @param {object} options
 * @param {{ headers: Headers, body: string | Record<string, unknown> }} options.request
 *   `body` is the raw compact JWE string or the parsed JSON object.
 * @param {Date} [options.now]
 * @returns {Promise<string | { credentials: Array<{ credential: string }> }>}
 */
export async function handleCredentialRequest({
  config, repositories, trustAnchors, authorizationServerMetadata, libraryIssuerMetadata, jwks,
}, { request: { headers, body }, now = new Date() }) {
  const { issuerUrl } = config;
  const verifyJws = createVerifyJws({
    trustAnchors: trustAnchors.keyAttestation, enforceHaipX5cRules: config.enforceHaipX5cRules, maxX5cLength: config.maxX5cLength, now,
  });
  const callbacks = {
    hash,
    generateRandom: (length) => randomBytes(length),
    encryptJwe,
    verifyJws: withAttestedKeys(verifyJws, config.batchSize ?? 1),
    getJwks: async () => jwks,
  };
  const openid4vciIssuer = new Openid4vciIssuer({ callbacks });
  const request = { method: 'POST', url: `${issuerUrl}/credential`, headers };

  const { subject, clientId } = await verifyAccessToken(callbacks, {
    config, request, authorizationServerMetadata, repositories, now,
  });
  const session = await repositories.sessions.get(subject);
  if (!session) throw oauthError(Oauth2ErrorCodes.InvalidToken, 'Unknown session', { status: 401, scheme: SupportedAuthenticationScheme.DPoP });

  if (typeof body === 'string' && config.credentialRequestEncryption) {
    callbacks.decryptJwe = createDecrypter(await loadKeyPair(repositories.keys, config.credentialRequestEncryption.keyRef)).decryptJwe;
  }
  const parsed = await parseRequest(openid4vciIssuer, body, libraryIssuerMetadata);
  if (parsed.credentialResponseEncryption) await checkEncryptionJwk(parsed.credentialResponseEncryption.jwk);
  checkRequestShape(parsed, config);
  if (parsed.credentialConfigurationId !== session.credentialConfigurationId) {
    throw oauthError(Oauth2ErrorCodes.InsufficientScope, 'The access token does not cover this credential configuration', { status: 403 });
  }
  const [jwt] = parsed.proofs.jwt;
  const cNonce = proofNonce(jwt);
  await checkNonce(cNonce, repositories.nonces, now);
  const proof = await verifyProof(openid4vciIssuer, {
    jwt, clientId, cNonce, parsed, libraryIssuerMetadata, now,
  });
  if (!config.walletSigningAlgs.includes(proof.header.alg)) {
    throw oauthError(Oauth2ErrorCodes.InvalidProof, `Proof must use ${config.walletSigningAlgs.join(', ')}`);
  }
  if (proof.keyAttestation) await checkKeyAttestation(proof, cNonce, now, config.keyAttestation.maxAgeSeconds, config.walletSigningAlgs, config.batchSize);
  const attestedKeys = proof.keyAttestation?.payload.attested_keys ?? [proof.signer.publicJwk];
  const signer = createSigner(await loadKeyPair(repositories.keys, session.credentialSigner.keyRef), session.credentialSigner);
  await spend(repositories, cNonce, subject);

  const { vct, validitySeconds } = config.credentialConfigurations[parsed.credentialConfigurationId];
  const credentials = await Promise.all(attestedKeys.map(async (attestedKey) => ({
    credential: await mintSdJwtVc({
      attestedKey,
      signer,
      issuer: issuerUrl,
      vct,
      claims: session.claims,
      selectivelyDisclosable: session.selectivelyDisclosable ?? [],
      validitySeconds,
      now,
    }),
  })));
  const { credentialResponse, credentialResponseJwt } = await openid4vciIssuer.createCredentialResponse({
    credentialRequest: parsed,
    credentials,
    credentialResponseEncryption: parsed.credentialResponseEncryption,
  });
  return credentialResponseJwt ?? credentialResponse;
}
