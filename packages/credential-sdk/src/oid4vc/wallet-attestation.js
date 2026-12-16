import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { JTI_RETENTION_SECONDS } from './constants.js';
import { oauthError } from './oauth-error.js';

/** @import { JtiRepository } from './create-issuer.js' */

/**
 * The Wallet Attestation checks the library leaves to us, on what it verified: the PoP is required,
 * `iat` present and the lifetime capped, and both JWTs signed with one of `algs`.
 *
 * @param {object} [verified] The library's `clientAttestation` result.
 * @param {*} [verified.clientAttestation]
 * @param {*} [verified.clientAttestationPop]
 * @param {number} maxLifetimeSeconds
 * @param {Array<string>} algs The issuer's `walletSigningAlgs`.
 */
export function checkWalletAttestation(verified, maxLifetimeSeconds, algs) {
  const { clientAttestation, clientAttestationPop } = verified ?? {};
  if (!clientAttestation || !clientAttestationPop) throw oauthError(Oauth2ErrorCodes.InvalidClient, 'Missing client attestation PoP', { status: 401 });
  const { payload } = clientAttestation;
  if (payload.iat === undefined || payload.exp - payload.iat > maxLifetimeSeconds) {
    throw oauthError(Oauth2ErrorCodes.InvalidClient, `Client attestation lifetime must not exceed ${maxLifetimeSeconds} seconds`, { status: 401 });
  }
  if (![clientAttestation.header.alg, clientAttestationPop.header.alg].every((alg) => algs.includes(alg))) {
    throw oauthError(Oauth2ErrorCodes.InvalidClient, `Client attestation and PoP must use ${algs.join(', ')}`, { status: 401 });
  }
}

/**
 * Records the Wallet Attestation PoP's `jti` and rejects one already recorded. Call it only after
 * `checkWalletAttestation`, so nothing is recorded for a PoP that fails a check.
 *
 * @param {object} verified The library's `clientAttestation` result, checked by `checkWalletAttestation`.
 * @param {JtiRepository} jtis The jti repository.
 */
export async function preventWalletAttestationReplay({ clientAttestationPop }, jtis) {
  const { jti, iat } = clientAttestationPop.payload;
  if (!await jtis.register({ jti, expiresAt: new Date((iat + JTI_RETENTION_SECONDS) * 1000), kind: 'client-attestation-pop' })) {
    throw oauthError(Oauth2ErrorCodes.InvalidClient, 'Client attestation PoP has already been used', { status: 401 });
  }
}
