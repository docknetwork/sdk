import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { JTI_RETENTION_SECONDS, SUPPORTED_SIGNING_ALGS } from './constants.js';
import { oauthError } from './oauth-error.js';

/** @import { JtiRepository } from './create-issuer.js' */

/**
 * The Wallet Attestation checks the library leaves to us, on what it verified: the PoP is required,
 * `iat` present and the lifetime capped, and both JWTs signed with a supported algorithm.
 *
 * @param {object} [verified] The library's `clientAttestation` result.
 * @param {*} [verified.clientAttestation]
 * @param {*} [verified.clientAttestationPop]
 * @param {number} maxLifetimeSeconds
 * @returns {void}
 */
export function checkWalletAttestation(verified, maxLifetimeSeconds) {
  const { clientAttestation, clientAttestationPop } = verified ?? {};
  if (!clientAttestation || !clientAttestationPop) throw oauthError(Oauth2ErrorCodes.InvalidClient, 'Missing client attestation PoP', { status: 401 });
  const { payload } = clientAttestation;
  if (payload.iat === undefined || payload.exp - payload.iat > maxLifetimeSeconds) {
    throw oauthError(Oauth2ErrorCodes.InvalidClient, `Client attestation lifetime must not exceed ${maxLifetimeSeconds} seconds`, { status: 401 });
  }
  if (![clientAttestation.header.alg, clientAttestationPop.header.alg].every((alg) => SUPPORTED_SIGNING_ALGS.includes(alg))) {
    throw oauthError(Oauth2ErrorCodes.InvalidClient, `Client attestation and PoP must use ${SUPPORTED_SIGNING_ALGS.join(', ')}`, { status: 401 });
  }
}

/**
 * Records the Wallet Attestation PoP's `jti` and rejects one already recorded. Call it only after
 * `checkWalletAttestation`, so nothing is recorded for a PoP that fails a check.
 *
 * @param {object} verified The library's `clientAttestation` result, checked by `checkWalletAttestation`.
 * @param {JtiRepository} jtis The jti repository.
 * @returns {Promise<void>}
 */
export async function preventWalletAttestationReplay({ clientAttestationPop }, jtis) {
  const { jti, iat } = clientAttestationPop.payload;
  if (!await jtis.register({ jti, expiresAt: new Date((iat + JTI_RETENTION_SECONDS) * 1000), kind: 'client-attestation-pop' })) {
    throw oauthError(Oauth2ErrorCodes.InvalidClient, 'Client attestation PoP has already been used', { status: 401 });
  }
}
