import { randomBytes } from 'node:crypto';
import { jwsHeaderFromSigner } from '@owf/jose';
import { dateToSeconds, stringToBytes, uint8ArrayToBase64Url } from '@owf/identity-common';
import { SdJwtVcInstance } from '@sd-jwt/sd-jwt-vc';
import { disclosureFrame } from './claim-paths.js';
import { hash } from './hash.js';

/** @import { Jwk } from '@owf/jose' */
/** @import { Signer } from './signer.js' */
/** @import { ClaimPath } from './claim-paths.js' */

/**
 * Signs an SD-JWT VC (`dc+sd-jwt`) bound to the attested key; the header names the signer as its description does.
 *
 * @param {object} options
 * @param {Jwk} options.attestedKey The verified key the credential is bound to (`cnf`).
 * @param {Signer} options.signer The credential signer.
 * @param {string} options.issuer `iss`.
 * @param {string} options.vct
 * @param {Record<string, unknown>} options.claims Plain claims, validated when the offer was created.
 * @param {ClaimPath[]} options.selectivelyDisclosable Claim paths; each resolves in `claims`.
 * @param {number} options.validitySeconds
 * @param {Date} [options.now]
 * @returns {Promise<string>} Compact SD-JWT VC with a trailing `~`.
 */
export async function mintSdJwtVc({
  attestedKey, signer, issuer, vct, claims, selectivelyDisclosable, validitySeconds, now = new Date(),
}) {
  if (!Number.isInteger(validitySeconds) || validitySeconds <= 0) throw new Error('validitySeconds must be a positive integer');

  const iat = dateToSeconds(now);
  const sdJwt = new SdJwtVcInstance({
    signAlg: signer.description.alg,
    hashAlg: 'sha-256',
    hasher: hash,
    saltGenerator: (length) => uint8ArrayToBase64Url(randomBytes(length)),
    signer: (data) => signer.sign(stringToBytes(data)),
  });
  return sdJwt.issue(
    {
      iss: issuer, vct, iat, nbf: iat, exp: iat + validitySeconds, cnf: { jwk: attestedKey }, ...claims,
    },
    disclosureFrame(selectivelyDisclosable),
    { header: jwsHeaderFromSigner(signer.description) },
  );
}
