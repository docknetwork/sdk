import { X509Certificate } from 'node:crypto';
import {
  checkHasKid, isSameKey, signWith, signingAlg,
} from './key.js';
import { SUPPORTED_SIGNING_ALGS } from './constants.js';
import { parseTrustAnchors, verifyX5cChain } from './verify-x5c-chain.js';

/** @import { Jwk, SignJwsCallback } from '@owf/jose' */
/** @import { KeyConfig } from './create-issuer.js' */
/** @import { LoadedKey } from './key.js' */

/**
 * @typedef {({kind: string, certificateChainPem: Array<string>, key: KeyConfig}|{kind: string, key: KeyConfig})} SignerConfig
 *   `kind` says how the JWT header names the signer: `'x5c'` (certificate chain) or `'jwk'` (bare key, published under its `kid`).
 */
/**
 * @typedef {{description: object, publicJwk: Jwk, sign: function(Uint8Array): Promise<string>, signJws: SignJwsCallback}} Signer
 *   What signs: the library's signer description, the public JWK (a `jwk` signer's as published, with `kid`, `alg`
 *   and `use`), `sign`, which returns the base64url signature, and the library's `signJws` callback signing with it;
 *   pass that callback only with this signer's `description`.
 */

/** Standard base64 DER certificates, leaf first. */
const toX5c = (chainPem) => chainPem.map((pem) => new X509Certificate(pem).raw.toString('base64'));

/**
 * Save- or offer-time check of a signer config, given its loaded key: a known kind and a key that signs with a
 * supported algorithm. A `jwk` signer's key needs a `kid`. An `x5c` signer needs a PEM certificate chain whose leaf
 * is the key and which validates against the issuer trust anchors. Requests skip it and only create the signer.
 * @param {LoadedKey} key The config's key, from `loadKey`.
 * @param {SignerConfig} config
 * @param {{ trustAnchors: (string[]|undefined), now: (Date|undefined) }} [context] Needed for an `x5c` signer only.
 * @returns {Promise<void>}
 * @throws {Error} naming the failed check, and the Key Reference once the kind is known
 */
export async function checkSigner(key, config, { trustAnchors, now } = {}) {
  const kind = config?.kind;
  if (kind !== 'x5c' && kind !== 'jwk') throw new Error(`unknown signer kind: ${kind}`);
  const { keyRef, publicJwk } = key;
  const alg = signingAlg(publicJwk);
  if (!SUPPORTED_SIGNING_ALGS.includes(alg)) {
    throw new Error(`key "${keyRef}" signs with ${alg ?? 'no algorithm'}; supported: ${SUPPORTED_SIGNING_ALGS.join(', ')}`);
  }
  if (kind === 'jwk') {
    checkHasKid(key);
    return;
  }
  if (trustAnchors === undefined) throw new Error(`x5c signer of key "${keyRef}" needs trustAnchors.issuer`);
  let x5c;
  try {
    x5c = toX5c(config.certificateChainPem);
  } catch {
    x5c = [];
  }
  if (x5c.length === 0) throw new Error(`x5c signer of key "${keyRef}" needs a non-empty PEM certificate chain`);
  const leafJwk = new X509Certificate(Buffer.from(x5c[0], 'base64')).publicKey.export({ format: 'jwk' });
  if (!await isSameKey(publicJwk, leafJwk)) throw new Error(`key "${keyRef}" does not match its leaf certificate`);
  try {
    await verifyX5cChain(x5c, { trustAnchors: parseTrustAnchors(trustAnchors), now });
  } catch (e) {
    throw new Error(`x5c signer of key "${keyRef}": certificate chain does not validate against the issuer trust anchors: ${e.message}`);
  }
}

/**
 * The signer of a checked config (see `checkSigner`), from its loaded key; reads nothing.
 * @param {LoadedKey} key The config's key, from `loadKey`.
 * @param {SignerConfig} config
 * @returns {Signer}
 */
export function createSigner(key, config) {
  const alg = signingAlg(key.publicJwk);
  let description;
  let publicJwk;
  if (config.kind === 'jwk') {
    publicJwk = { ...key.publicJwk, alg, use: 'sig' };
    description = { method: 'jwk', alg, publicJwk };
  } else {
    const { kid: _kid, ...keyOnly } = key.publicJwk;
    publicJwk = keyOnly;
    description = { method: 'x5c', alg, x5c: toX5c(config.certificateChainPem) };
  }
  const sign = signWith(key.privateKey, alg);
  return {
    description,
    publicJwk,
    sign,
    signJws: async (_description, { signingInputBytes }) => ({ signature: await sign(signingInputBytes), signerJwk: publicJwk }),
  };
}
