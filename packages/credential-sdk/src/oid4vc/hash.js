import { createHash } from 'node:crypto';

const ALGORITHMS = new Set(['sha-256', 'sha-384', 'sha-512']);

/**
 * The `hash` callback of the OpenID4VC libraries (IANA `sha-256` style names, which Node >= 22
 * accepts as is).
 * @param {string | ArrayBuffer | Uint8Array} data
 * @param {string} alg
 */
export const hash = (data, alg) => {
  if (!ALGORITHMS.has(alg)) {
    throw new Error(`Unsupported hash algorithm: ${alg}`);
  }
  const input = typeof data === 'string' || ArrayBuffer.isView(data) ? data : new Uint8Array(data);
  return createHash(alg).update(input).digest();
};
