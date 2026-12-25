import { createPublicKey, X509Certificate } from 'node:crypto';
import { assertKeyAllowedForSignatureAlgorithm } from '@owf/jose';
import { toDer } from '@owf/x509';
import { SUPPORTED_SIGNING_ALGS } from './constants.js';
import { verifyWith } from './key.js';
import { verifyX5cChain } from './verify-x5c-chain.js';

/** @import { VerifyJwsCallback } from '@owf/jose' */
/** @import { TrustAnchor } from './verify-x5c-chain.js' */

/**
 * Builds a fail-closed `verifyJws` callback for `SUPPORTED_SIGNING_ALGS`. Signers: `x5c` (chain must reach a trust
 * anchor, the leaf key verifies) and `jwk` (the embedded key verifies; the library binds it, e.g. to
 * a DPoP or attestation `cnf` key). Every other signer method, algorithm or error yields
 * `{ verified: false }`.
 *
 * @param {object} options
 * @param {Array<TrustAnchor>} options.trustAnchors
 *   CA certificates parsed by `parseTrustAnchors`, for `x5c` signers.
 * @param {boolean} [options.enforceHaipX5cRules]
 * @param {number} [options.maxX5cLength]
 * @param {Date} [options.now] Chain validation time, defaults to the current time.
 * @returns {VerifyJwsCallback}
 */
export function createVerifyJws({
  trustAnchors, enforceHaipX5cRules, maxX5cLength, now,
}) {
  return async (signer, { signingInputBytes, signature }) => {
    if (!SUPPORTED_SIGNING_ALGS.includes(signer.alg) || (signer.method !== 'x5c' && signer.method !== 'jwk')) return { verified: false };
    try {
      if (signer.method === 'x5c') {
        await verifyX5cChain(signer.x5c, {
          trustAnchors, enforceHaipX5cRules, maxX5cLength, now,
        });
      }
      const publicKey = signer.method === 'x5c'
        ? new X509Certificate(toDer(signer.x5c[0])).publicKey
        : createPublicKey({ key: signer.publicJwk, format: 'jwk' });
      const signerJwk = signer.method === 'x5c' ? publicKey.export({ format: 'jwk' }) : signer.publicJwk;
      assertKeyAllowedForSignatureAlgorithm({ jwk: signerJwk, alg: signer.alg });
      return verifyWith(publicKey, signer.alg, signingInputBytes, signature) ? { verified: true, signerJwk } : { verified: false };
    } catch {
      return { verified: false };
    }
  };
}
