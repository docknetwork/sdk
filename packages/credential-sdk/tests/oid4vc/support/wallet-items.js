/**
 * Wallet-side items of an OpenID4VCI exchange, one function each. Every default is valid; `claims` and
 * `header` override single members (an `undefined` value drops one). Keys are `{ privateKey, jwk }`
 * as `newKey` makes them; a provider is `{ key, x5c }` like `walletProvider`.
 */
import { KeyObject, randomUUID, sign as nodeSign } from 'node:crypto';
import { CompactEncrypt, SignJWT, importJWK } from 'jose';
import { sha256 } from './helpers.js';

/** The client id the EUDI Android reference wallet sends. */
export const CLIENT_ID = 'eudiw-abca';

const seconds = (date) => Math.floor(date.getTime() / 1000);
/** `jose` cannot sign ES256K or Ed448, so those are signed with `node:crypto`. */
const NODE_SIGNED = { ES256K: ['sha256', { dsaEncoding: 'ieee-p1363' }], Ed448: [null, {}] };
const sign = async (payload, header, key) => {
  const protectedHeader = { alg: 'ES256', ...header };
  const signingKey = await key;
  if (!(protectedHeader.alg in NODE_SIGNED)) return new SignJWT(payload).setProtectedHeader(protectedHeader).sign(signingKey);
  const [hash, options] = NODE_SIGNED[protectedHeader.alg];
  const input = [protectedHeader, payload].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  const nodeKey = signingKey instanceof KeyObject ? signingKey : KeyObject.from(signingKey);
  return `${input}.${nodeSign(hash, Buffer.from(input), { key: nodeKey, ...options }).toString('base64url')}`;
};

/** Wallet Attestation (`OAuth-Client-Attestation`), signed by the Wallet Provider over the wallet's `cnf` key. */
export const walletAttestation = ({
  provider, cnfJwk, now, claims, header,
}) => sign({
  iss: 'https://wallet-provider.example', sub: CLIENT_ID, iat: seconds(now), exp: seconds(now) + 300, cnf: { jwk: cnfJwk }, ...claims,
}, { typ: 'oauth-client-attestation+jwt', x5c: provider.x5c, ...header }, provider.key);

/** Wallet Attestation PoP (`OAuth-Client-Attestation-PoP`), signed by the attestation's `cnf` key. */
export const attestationPop = ({
  key, audience, now, claims, header,
}) => sign({
  iss: CLIENT_ID, aud: audience, jti: randomUUID(), iat: seconds(now), nbf: seconds(now), ...claims,
}, { typ: 'oauth-client-attestation-pop+jwt', ...header }, key.privateKey);

/** DPoP proof for a POST to `htu`; with `accessToken` it carries `ath`. */
export const dpop = ({
  key, htu, now, accessToken, claims, header,
}) => sign({
  htm: 'POST', htu, jti: randomUUID(), iat: seconds(now), ...(accessToken && { ath: sha256(accessToken).toString('base64url') }), ...claims,
}, { typ: 'dpop+jwt', jwk: key.jwk, ...header }, key.privateKey);

/** Key Attestation over `attestedJwks`, signed by the Wallet Provider. */
export const keyAttestation = ({
  provider, attestedJwks, nonce, now, claims, header,
}) => sign({
  iat: seconds(now),
  exp: seconds(now) + 31 * 86400,
  attested_keys: attestedJwks,
  nonce,
  key_storage: ['iso_18045_high'],
  user_authentication: ['iso_18045_high'],
  ...claims,
}, { typ: 'key-attestation+jwt', x5c: provider.x5c, ...header }, provider.key);

/** `jwt` proof signed by `key`; it names the key as attested key 0 and carries `keyAttestation` when given. */
export const jwtProof = ({
  key, audience, nonce, now, keyAttestation: attestation, claims, header,
}) => sign({
  aud: audience, iat: seconds(now), iss: CLIENT_ID, nonce, ...claims,
}, {
  typ: 'openid4vci-proof+jwt', kid: '0', ...(attestation && { key_attestation: attestation }), ...header,
}, key.privateKey);

/** Credential request body as a compact JWE to the issuer's request-encryption key. */
export const encryptRequest = async ({ body, issuerJwk, header }) => new CompactEncrypt(new TextEncoder().encode(JSON.stringify(body)))
  .setProtectedHeader({
    alg: 'ECDH-ES', enc: 'A128GCM', kid: issuerJwk.kid, ...header,
  })
  .encrypt(await importJWK(issuerJwk, 'ECDH-ES'));
