import { createPublicKey } from 'node:crypto';
import { assertKeyAllowedForSignatureAlgorithm } from '@owf/jose';
import { SUPPORTED_SIGNING_ALGS } from './constants.js';
import { verifyWith } from './key.js';
import { readCertificate, verifyX5cChain } from './verify-x5c-chain.js';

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
 * @param {Date} [options.now] Chain validation time, defaults to the current time.
 * @returns {VerifyJwsCallback}
 */
export function createVerifyJws({ trustAnchors, now }) {
  return async (signer, { signingInputBytes, signature }) => {
    if (!SUPPORTED_SIGNING_ALGS.includes(signer.alg) || (signer.method !== 'x5c' && signer.method !== 'jwk')) return { verified: false };
    try {
      if (signer.method === 'x5c') await verifyX5cChain(signer.x5c, { trustAnchors, now });
      const publicKey = signer.method === 'x5c'
        ? readCertificate(signer.x5c[0]).publicKey
        : createPublicKey({ key: signer.publicJwk, format: 'jwk' });
      // The library binds a `jwk` signer by the key it embedded, so hand that back as given.
      const signerJwk = signer.method === 'x5c' ? publicKey.export({ format: 'jwk' }) : signer.publicJwk;
      assertKeyAllowedForSignatureAlgorithm({ jwk: signerJwk, alg: signer.alg });
      return verifyWith(publicKey, signer.alg, signingInputBytes, signature) ? { verified: true, signerJwk } : { verified: false };
    } catch {
      return { verified: false };
    }
  };
}
