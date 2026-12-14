import {
  createPrivateKey, createPublicKey, sign, verify,
} from 'node:crypto';
import { calculateJwkThumbprint } from 'jose';
import { base64UrlToUint8Array, uint8ArrayToBase64Url } from '@owf/identity-common';
import { signatureAlgorithmCurves, zPublicJwk } from '@owf/jose';
import { SIGNING_HASHES } from './constants.js';

/** @import { Jwk } from '@owf/jose' */
/** @import { KeyObject } from 'node:crypto' */
/** @import { KeyConfig, KeyRepository } from './create-issuer.js' */

const DSA_ENCODING = 'ieee-p1363';

/**
 * Whether two public JWKs are the same key, whatever their other members (RFC 7638 thumbprints).
 * @param {Jwk} a @param {Jwk} b @returns {Promise<boolean>}
 */
export const isSameKey = async (a, b) => await calculateJwkThumbprint(a) === await calculateJwkThumbprint(b);

/**
 * @typedef {{keyRef: string, privateKey: KeyObject, publicJwk: Jwk}} LoadedKey A key read from the Key Repository.
 *   `publicJwk` has only the key's public members, and `kid` when there is one.
 */

/**
 * Reads a key from the Key Repository. `publicJwk` is computed from the private key. Its `kid` comes from the
 * config's `publicJwk` when one is given (after checking it is a public JWK of this key), else from the stored key.
 * Which algorithms the key can be used with is checked by whoever uses it.
 * @param {KeyRepository} keys
 * @param {KeyConfig} [key]
 * @returns {Promise<LoadedKey>}
 * @throws {Error} naming the Key Reference when a given `publicJwk` is not a public JWK, the key is missing,
 *   not a private JWK, or does not match the given `publicJwk`
 */
export async function loadKey(keys, { keyRef, publicJwk } = {}) {
  if (publicJwk !== undefined) {
    const parsed = zPublicJwk.safeParse(publicJwk);
    if (!parsed.success) throw new Error(`key "${keyRef}" publicJwk is not a public JWK: ${parsed.error.issues[0].message}`);
  }
  const jwk = typeof keyRef === 'string' && keyRef !== '' ? await keys.get(keyRef) : undefined;
  if (jwk === undefined) throw new Error(`key "${keyRef}" is not in the key repository`);
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: jwk, format: 'jwk' });
  } catch (e) {
    throw new Error(`key "${keyRef}" is not usable: ${e.message}`);
  }
  const keyJwk = createPublicKey(privateKey).export({ format: 'jwk' });
  if (publicJwk !== undefined && !await isSameKey(keyJwk, publicJwk)) {
    throw new Error(`key "${keyRef}" does not match its publicJwk`);
  }
  const { kid } = publicJwk ?? jwk;
  return {
    keyRef,
    privateKey,
    publicJwk: { ...keyJwk, ...(typeof kid === 'string' && kid !== '' && { kid }) },
  };
}

/** @param {LoadedKey} key @throws {Error} naming the Key Reference unless the key has a `kid` */
export function checkHasKid({ keyRef, publicJwk }) {
  if (publicJwk.kid === undefined) throw new Error(`key "${keyRef}" must have a kid`);
}

const CURVE_ALGS = Object.fromEntries(Object.entries(signatureAlgorithmCurves).map(([alg, crv]) => [crv, alg]));

/** The JWS algorithm a key signs with, by its curve; `undefined` when none. @param {Jwk} jwk @returns {(string|undefined)} */
export const signingAlg = ({ crv }) => CURVE_ALGS[crv];

/**
 * Signs with a private key: the base64url JWS signature of the bytes.
 * @param {KeyObject} privateKey
 * @param {string} alg One of `SUPPORTED_SIGNING_ALGS`, matching the key.
 * @returns {function(Uint8Array): Promise<string>}
 */
export function signWith(privateKey, alg) {
  return async (bytes) => uint8ArrayToBase64Url(sign(SIGNING_HASHES[alg], bytes, { key: privateKey, dsaEncoding: DSA_ENCODING }));
}

/**
 * Verifies a base64url JWS signature made as `signWith` makes them.
 * @param {KeyObject} publicKey
 * @param {string} alg One of `SUPPORTED_SIGNING_ALGS`, matching the key.
 * @param {Uint8Array} bytes
 * @param {string} signature
 * @returns {boolean}
 */
export const verifyWith = (publicKey, alg, bytes, signature) => verify(SIGNING_HASHES[alg], bytes, { key: publicKey, dsaEncoding: DSA_ENCODING }, base64UrlToUint8Array(signature));
