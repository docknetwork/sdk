import { randomBytes } from 'node:crypto';

/** @import { IssuerRepositories } from './create-issuer.js' */

/**
 * The nonce endpoint: issues a fresh, anonymous `c_nonce` and returns the response body.
 *
 * @param {{config: object, repositories: IssuerRepositories}} context
 * @param {object} options
 * @param {Date} [options.now] Defaults to the current time.
 */
export async function handleNonceRequest({ config, repositories }, { now = new Date() }) {
  const cNonce = randomBytes(32).toString('base64url');
  await repositories.nonces.issue({ cNonce, expiresAt: new Date(now.getTime() + config.nonceTtlSeconds * 1000) });
  return { c_nonce: cNonce };
}
