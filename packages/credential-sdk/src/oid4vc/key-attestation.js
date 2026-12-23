import { isJwtTyp } from '@owf/identity-common';
import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { calculateJwkThumbprint, decodeJwt } from 'jose';
import { KEY_PROOF_JWT_TYP, SKEW_SECONDS } from './constants.js';
import { oauthError } from './oauth-error.js';

/**
 * Refuses a proof that carries `x5c`: the metadata publishes `jwk` only, and the Trust Anchors of `base` are
 * meant for Key Attestations.
 * Verifies a proof that names its key only by `kid` against the first `maxKeys` keys of its `key_attestation`;
 * OpenID4VCI does not define what such a `kid` means.
 * Proofs are recognised by `typ` as the library does, `application/` prefix included.
 * @param {number} maxKeys
 */
export const withAttestedKeys = (base, maxKeys) => async (signer, ctx) => {
  const { typ, x5c, key_attestation: attestation } = ctx.protectedHeader;
  const isKeyProof = isJwtTyp(typ, KEY_PROOF_JWT_TYP);
  if (isKeyProof && x5c !== undefined) return { verified: false };
  if (!isKeyProof || signer.method !== 'custom') return base(signer, ctx);
  try {
    const keys = decodeJwt(attestation).attested_keys;
    const results = await Promise.all((Array.isArray(keys) ? keys.slice(0, maxKeys) : [])
      .map((publicJwk) => base({ method: 'jwk', alg: signer.alg, publicJwk }, ctx)));
    return results.find((result) => result.verified) ?? { verified: false };
  } catch {
    return { verified: false };
  }
};

/**
 * The Key Attestation checks the library leaves to us, on what it verified: signed with one of `algs`, `nonce`
 * equal to the `c_nonce`, `iat` fresh, 1..`batchSize` distinct attested keys (one when unset).
 *
 * @param {object} proof The library's verified proof.
 * @param {*} [proof.keyAttestation]
 * @param {string} cNonce
 * @param {Date} now
 * @param {number} maxAgeSeconds The oldest `iat` accepted.
 * @param {Array<string>} algs The issuer's `walletSigningAlgs`.
 * @param {number} [batchSize] The advertised Batch Issuance limit; unset means one key.
 */
export async function checkKeyAttestation(proof, cNonce, now, maxAgeSeconds, algs, batchSize = 1) {
  const { payload: { iat, nonce, attested_keys: attestedKeys }, header } = proof.keyAttestation;
  const age = now.getTime() / 1000 - iat;
  if (!algs.includes(header.alg)) throw oauthError(Oauth2ErrorCodes.InvalidProof, `Key attestation must use ${algs.join(', ')}`);
  if (nonce !== cNonce) throw oauthError(Oauth2ErrorCodes.InvalidProof, "Key attestation 'nonce' does not match the proof 'nonce'");
  if (!(age <= maxAgeSeconds + SKEW_SECONDS && age >= -SKEW_SECONDS)) throw oauthError(Oauth2ErrorCodes.InvalidProof, 'Key attestation is not fresh');
  if (attestedKeys.length > batchSize) throw oauthError(Oauth2ErrorCodes.InvalidProof, batchSize === 1 ? 'Exactly one attested key is required' : `At most ${batchSize} attested keys are allowed`);
  let thumbprints;
  try {
    thumbprints = await Promise.all(attestedKeys.map((key) => calculateJwkThumbprint(key)));
  } catch {
    throw oauthError(Oauth2ErrorCodes.InvalidProof, 'Attested keys must be valid JWKs');
  }
  if (new Set(thumbprints).size !== attestedKeys.length) throw oauthError(Oauth2ErrorCodes.InvalidProof, 'Attested keys must be distinct');
}
