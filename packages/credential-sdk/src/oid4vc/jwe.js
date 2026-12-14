import {
  CompactEncrypt, compactDecrypt, decodeProtectedHeader, importJWK,
} from 'jose';
import { base64UrlToUint8Array, bytesToString, stringToBytes } from '@owf/identity-common';
import { ENCRYPTION_ALG, ENCRYPTION_ENCS } from './constants.js';
import { checkHasKid } from './key.js';

/** @import { DecryptJweCallback, EncryptJweCallback, Jwk } from '@owf/jose' */
/** @import { LoadedKey } from './key.js' */

/** @typedef {{ jwe: string, encryptionJwk: Jwk }} EncryptJweResult */
/**
 * @typedef {{ publicJwk: Jwk, decryptJwe: DecryptJweCallback }} Decrypter The request-encryption key: its JWK
 *   as published (with `kid`, `alg` and `use`) and the library's `decryptJwe` callback.
 */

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
 * Save-time check of the loaded request-encryption key: it has a `kid` and can decrypt with `ENCRYPTION_ALG`.
 * Requests skip it and only create the decrypter.
 * @param {LoadedKey} key
 * @returns {Promise<void>}
 * @throws {Error} naming the Key Reference and the failed check
 */
export async function checkDecryptionKey(key) {
  checkHasKid(key);
  try {
    await importJWK(key.publicJwk, ENCRYPTION_ALG);
  } catch (e) {
    throw new Error(`key "${key.keyRef}" cannot decrypt with ${ENCRYPTION_ALG}: ${e.message}`);
  }
}

/**
 * The decrypter of a checked request-encryption key (see `checkDecryptionKey`); reads nothing. Its `decryptJwe`
 * refuses (`decrypted: false`) any `alg` other than ECDH-ES, any `enc` other than A128GCM/A256GCM, and a `kid`
 * that is not the key's.
 * @param {LoadedKey} key The key, from `loadKey`.
 * @returns {Decrypter}
 */
export function createDecrypter({ privateKey, publicJwk: keyJwk }) {
  const publicJwk = { ...keyJwk, alg: ENCRYPTION_ALG, use: 'enc' };
  const decryptJwe = async (jwe) => {
    try {
      const header = decodeProtectedHeader(jwe);
      if (header.alg !== ENCRYPTION_ALG || !ENCRYPTION_ENCS.includes(String(header.enc)) || header.kid !== publicJwk.kid) return { decrypted: false };
      const { plaintext } = await compactDecrypt(jwe, privateKey, {
        keyManagementAlgorithms: [ENCRYPTION_ALG], contentEncryptionAlgorithms: ENCRYPTION_ENCS,
      });
      return { decrypted: true, payload: bytesToString(plaintext, { stripByteOrderMark: true }), decryptionJwk: publicJwk };
    } catch {
      return { decrypted: false };
    }
  };
  return { publicJwk, decryptJwe };
}
