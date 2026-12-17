import {
  CompactEncrypt, compactDecrypt, decodeProtectedHeader, importJWK,
} from 'jose';
import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { base64UrlToUint8Array, bytesToString, stringToBytes } from '@owf/identity-common';
import { ENCRYPTION_ALG, ENCRYPTION_ENCS, ENCRYPTION_USAGE } from './constants.js';
import { publishedJwk } from './key.js';
import { oauthError } from './oauth-error.js';

/** @import { DecryptJweCallback, EncryptJweCallback, Jwk } from '@owf/jose' */
/** @import { KeyPair } from './key.js' */

/** @typedef {{ jwe: string, encryptionJwk: Jwk }} EncryptJweResult */
/** @typedef {{ decryptJwe: DecryptJweCallback }} Decrypter The library's `decryptJwe` callback over the request-encryption key. */

/**
 * `encryptJwe` callback for the OpenID4VC libraries: a compact JWE with `jose`. `alg` ECDH-ES and
 * `enc` A128GCM or A256GCM only; anything else throws.
 *
 * @satisfies {EncryptJweCallback}
 * @returns {Promise<EncryptJweResult>}
 */
export const encryptJwe = async (encryptor, data) => {
  if (encryptor.alg !== ENCRYPTION_ALG) throw new Error(`unsupported JWE algorithm: ${encryptor.alg}`);
  if (!ENCRYPTION_ENCS.includes(encryptor.enc)) throw new Error(`unsupported JWE content encryption: ${encryptor.enc}`);
  const { publicJwk, apu, apv } = encryptor;
  const jwe = await new CompactEncrypt(stringToBytes(data))
    .setProtectedHeader({ alg: ENCRYPTION_ALG, enc: encryptor.enc, ...(publicJwk.kid && { kid: publicJwk.kid }) })
    .setKeyManagementParameters({
      ...(apu && { apu: base64UrlToUint8Array(apu) }),
      ...(apv && { apv: base64UrlToUint8Array(apv) }),
    })
    .encrypt(await importJWK(publicJwk, ENCRYPTION_ALG));
  return { jwe, encryptionJwk: publicJwk };
};

/**
 * Refuses a wallet's response-encryption JWK that `encryptJwe` could not use: not a public key for `ENCRYPTION_ALG`.
 * @param {Jwk} jwk
 */
export async function checkEncryptionJwk(jwk) {
  const key = await importJWK(jwk, ENCRYPTION_ALG).catch(() => undefined);
  if (key?.type !== 'public') {
    throw oauthError(Oauth2ErrorCodes.InvalidEncryptionParameters, `credential_response_encryption.jwk must be a public ${ENCRYPTION_ALG} key`);
  }
}

/**
 * Save-time check of the loaded request-encryption key: it can decrypt with `ENCRYPTION_ALG`.
 * Requests skip it and only create the decrypter.
 * @param {KeyPair} keyPair
 * @throws {Error} naming the Key Reference and the failed check
 */
export async function checkDecryptionKey(keyPair) {
  try {
    await importJWK(publishedJwk(keyPair, ENCRYPTION_USAGE), ENCRYPTION_ALG);
  } catch (e) {
    throw new Error(`private key "${keyPair.keyRef}" cannot decrypt with ${ENCRYPTION_ALG}: ${e.message}`);
  }
}

/**
 * The decrypter of a checked request-encryption key (see `checkDecryptionKey`); reads nothing. Its `decryptJwe`
 * refuses (`decrypted: false`) any `alg` other than ECDH-ES, any `enc` other than A128GCM/A256GCM, and a `kid`
 * that is not the key's.
 * @param {KeyPair} keyPair The key, from `loadKeyPair`.
 * @returns {Decrypter}
 */
export function createDecrypter(keyPair) {
  const { privateKey } = keyPair;
  const decryptionJwk = publishedJwk(keyPair, ENCRYPTION_USAGE);
  const decryptJwe = async (jwe) => {
    try {
      const header = decodeProtectedHeader(jwe);
      if (header.alg !== ENCRYPTION_ALG || !ENCRYPTION_ENCS.includes(String(header.enc)) || header.kid !== decryptionJwk.kid) return { decrypted: false };
      const { plaintext } = await compactDecrypt(jwe, privateKey, {
        keyManagementAlgorithms: [ENCRYPTION_ALG], contentEncryptionAlgorithms: ENCRYPTION_ENCS,
      });
      return { decrypted: true, payload: bytesToString(plaintext, { stripByteOrderMark: true }), decryptionJwk };
    } catch {
      return { decrypted: false };
    }
  };
  return { decryptJwe };
}
