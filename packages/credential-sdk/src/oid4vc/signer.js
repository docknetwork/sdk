import { X509Certificate } from 'node:crypto';
import { assertKeyAllowedForSignatureAlgorithm } from '@owf/jose';
import { publishedJwk, signWith } from './key.js';
import { SUPPORTED_SIGNING_ALGS } from './constants.js';
import { parseTrustAnchors, verifyX5cChain } from './verify-x5c-chain.js';

/** @import { SignJwsCallback } from '@owf/jose' */
/** @import { KeyPair } from './key.js' */

/**
 * @typedef {({kind: string, keyRef: string, certificateChainPem: Array<string>}|{kind: string, keyRef: string})} SignerConfig
 *   `kind` says how the JWT header names the signer: `'x5c'` (certificate chain) or `'jwk'` (bare key, published under its `kid`).
 */
/**
 * @typedef {{description: object, sign: function(Uint8Array): Promise<string>, signJws: SignJwsCallback}} Signer
 *   What signs: the library's signer description, `sign`, which returns the base64url signature, and the library's
 *   `signJws` callback signing with it; pass that callback only with this signer's `description`.
 */

/** The signer config of the access-token key: published in the JWKS and signing the access tokens. @param {string} keyRef @returns {SignerConfig} */
export const accessTokenSignerConfig = (keyRef) => ({ kind: 'jwk', keyRef });

/** Standard base64 DER certificates, leaf first. */
const toX5c = (chainPem) => chainPem.map((pem) => new X509Certificate(pem).raw.toString('base64'));

/**
 * Save- or offer-time check of a signer config, given its loaded key: a known kind and a key that signs with a
 * supported algorithm. An `x5c` signer needs a PEM certificate chain whose leaf
 * is the key and which validates against the issuer trust anchors. Requests skip it and only create the signer.
 * @param {KeyPair} keyPair The config's key, from `loadKeyPair`.
 * @param {SignerConfig} config
 * @param {{ trustAnchors: (string[]|undefined), enforceHaipX5cRules: (boolean|undefined), maxX5cLength: (number|undefined), now: (Date|undefined) }} [context]
 *   The issuer trust anchors, the HAIP switch, the `x5c` length limit and the time; needed for an `x5c` signer only.
 * @throws {Error} naming the failed check, and the Key Reference once the kind is known
 */
export async function checkSigner(keyPair, config, {
  trustAnchors, enforceHaipX5cRules, maxX5cLength, now,
} = {}) {
  const kind = config?.kind;
  if (kind !== 'x5c' && kind !== 'jwk') throw new Error(`unknown signer kind: ${kind}`);
  const { keyRef, publicKey, alg } = keyPair;
  if (!SUPPORTED_SIGNING_ALGS.includes(alg)) {
    throw new Error(`private key "${keyRef}" signs with ${alg ?? 'no algorithm'}, which is unsupported; supported: ${SUPPORTED_SIGNING_ALGS.join(', ')}`);
  }
  try {
    assertKeyAllowedForSignatureAlgorithm({ jwk: publicKey.export({ format: 'jwk' }), alg });
  } catch (e) {
    throw new Error(`private key "${keyRef}" signs with ${alg}, which does not fit the key: ${e.message}`);
  }
  if (kind === 'jwk') return;
  if (trustAnchors === undefined) throw new Error(`x5c signer of private key "${keyRef}" needs issuerTrustAnchors`);
  let x5c;
  try {
    x5c = toX5c(config.certificateChainPem);
  } catch {
    x5c = [];
  }
  if (x5c.length === 0) throw new Error(`x5c signer of private key "${keyRef}" needs a non-empty PEM certificate chain`);
  if (!publicKey.equals(new X509Certificate(Buffer.from(x5c[0], 'base64')).publicKey)) throw new Error(`private key "${keyRef}" does not match the public key of its leaf certificate`);
  try {
    await verifyX5cChain(x5c, {
      trustAnchors: parseTrustAnchors(trustAnchors), enforceHaipX5cRules, maxX5cLength, now,
    });
  } catch (e) {
    throw new Error(`x5c signer of private key "${keyRef}": certificate chain does not validate against the issuer trust anchors: ${e.message}`);
  }
}

/**
 * The signer of a checked config (see `checkSigner`), from its loaded key; reads nothing.
 * @param {KeyPair} keyPair The config's key, from `loadKeyPair`.
 * @param {SignerConfig} config
 * @returns {Signer}
 */
export function createSigner(keyPair, config) {
  const { alg } = keyPair;
  let description;
  let signerJwk;
  if (config.kind === 'jwk') {
    signerJwk = publishedJwk(keyPair, { alg, use: 'sig' });
    description = { method: 'jwk', alg, publicJwk: signerJwk };
  } else {
    signerJwk = keyPair.publicKey.export({ format: 'jwk' });
    description = { method: 'x5c', alg, x5c: toX5c(config.certificateChainPem) };
  }
  const sign = signWith(keyPair.privateKey, alg);
  return {
    description,
    sign,
    signJws: async (_description, { signingInputBytes }) => ({ signature: await sign(signingInputBytes), signerJwk }),
  };
}
