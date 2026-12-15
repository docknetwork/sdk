import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { decodeJwt } from 'jose';
import { JTI_RETENTION_SECONDS } from './constants.js';
import { oauthError } from './oauth-error.js';

/** @import { JtiRepository } from './create-issuer.js' */

/**
 * The DPoP check the library leaves to us: replay. Records the proof's `jti` and rejects one already recorded.
 * Call it only after the library verified the request;
 * `jti` and `iat` are read from that verified `DPoP` header, so nothing is registered for a bad proof.
 * A `jtis.register` failure propagates unchanged; a replay is `invalid_dpop_proof`.
 *
 * @param {Headers} headers
 * @param {JtiRepository} jtis The jti repository.
 * @param {object} [rejection] How the endpoint presents the rejection.
 * @param {number} [rejection.status]
 * @param {string} [rejection.scheme]
 */
export async function preventDpopReplay(headers, jtis, rejection) {
  const { jti, iat } = decodeJwt(headers.get('DPoP'));
  if (!await jtis.register({ jti, expiresAt: new Date((iat + JTI_RETENTION_SECONDS) * 1000), kind: 'dpop' })) {
    throw oauthError(Oauth2ErrorCodes.InvalidDpopProof, `Dpop jwt with jti value '${jti}' has already been used.`, rejection);
  }
}
