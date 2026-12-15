import {
  createPrivateKey, createPublicKey, sign, verify,
} from 'node:crypto';
import { calculateJwkThumbprint } from 'jose';
import { base64UrlToUint8Array, uint8ArrayToBase64Url } from '@owf/identity-common';
import { signatureAlgorithmCurves } from '@owf/jose';
import { SIGNING_HASHES } from './constants.js';

/** @import { Jwk } from '@owf/jose' */
/** @import { KeyObject } from 'node:crypto' */
/** @import { KeyRepository } from './create-issuer.js' */

const DSA_ENCODING = 'ieee-p1363';

/**
 * @typedef {{keyRef: string, privateKey: KeyObject, publicKey: KeyObject, kid: string}} KeyPair A key read from the Key Repository:
 *   the public key is derived from the private one, `kid` is the stored one or the key's RFC 7638 thumbprint.
 */

/**
 * Reads a key pair from the Key Repository. Which algorithms the key can be used with is checked by whoever uses it.
 * @param {KeyRepository} keys
 * @param {string} keyRef
 * @returns {Promise<KeyPair>}
 * @throws {Error} naming the Key Reference when the key is missing, not a private key, or has a stored `kid` that is not a non-empty string
 */
export async function loadKeyPair(keys, keyRef) {
  const stored = typeof keyRef === 'string' && keyRef !== '' ? await keys.get(keyRef) : undefined;
  if (stored === undefined) throw new Error(`private key "${keyRef}" is not in the Key Repository`);
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: stored, format: 'jwk' });
  } catch (e) {
    throw new Error(`private key "${keyRef}" is not usable: ${e.message}`);
  }
  const publicKey = createPublicKey(privateKey);
  if (stored.kid !== undefined && (typeof stored.kid !== 'string' || stored.kid === '')) throw new Error(`private key "${keyRef}" has a kid that is not a non-empty string`);
  return {
    keyRef, privateKey, publicKey, kid: stored.kid ?? await calculateJwkThumbprint(publicKey.export({ format: 'jwk' })),
  };
}

/**
 * The published form of a key: its public JWK with its `kid`, `alg` and `use`. The one place a key becomes a JWK.
 * @param {KeyPair} keyPair
 * @param {{ alg: string, use: string }} usage
 * @returns {Jwk}
 */
export const publishedJwk = ({ publicKey, kid }, { alg, use }) => ({
  ...publicKey.export({ format: 'jwk' }), kid, alg, use,
});

const CURVE_ALGS = Object.fromEntries(Object.entries(signatureAlgorithmCurves).map(([alg, crv]) => [crv, alg]));

/** The JWS algorithm a key signs with, by its curve; `undefined` when none. @param {KeyObject} publicKey @returns {(string|undefined)} */
export const signingAlg = (publicKey) => CURVE_ALGS[publicKey.export({ format: 'jwk' }).crv];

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
