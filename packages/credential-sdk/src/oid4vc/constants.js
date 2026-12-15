/**
 * Protocol values and lifetime defaults. The fixed values are not caller-configurable; `DEFAULT_LIFETIMES` are
 * the defaults of the optional Issuer Configuration lifetimes.
 */
import { constants } from 'node:crypto';
import { JwaContentEncryptionAlgorithm, JwaKeyManagementAlgorithm, JwaSignatureAlgorithm } from '@owf/jose';

/** Replay window of DPoP proofs, fixed by us and passed to the library explicitly so `JTI_RETENTION_SECONDS` can never drift from what it accepts. */
export const MAX_PROOF_AGE_SECONDS = 300;
/** Clock skew accepted on every wallet-supplied JWT; passed explicitly for the same reason as `MAX_PROOF_AGE_SECONDS`. */
export const SKEW_SECONDS = 30;
/** How long a seen proof ID (`jti`) is remembered, counted from the proof's `iat`: once past it the proof can no longer be accepted. */
export const JTI_RETENTION_SECONDS = MAX_PROOF_AGE_SECONDS + SKEW_SECONDS;
/** The headers a Wallet Attestation travels in; ignored when no Wallet Attestation providers are configured. */
export const WALLET_ATTESTATION_HEADER = 'OAuth-Client-Attestation';
export const WALLET_ATTESTATION_POP_HEADER = 'OAuth-Client-Attestation-PoP';
export const PROOF_TYP = 'openid4vci-proof+jwt';

/** The Node hash of each supported JWS algorithm; one entry per supported algorithm. EdDSA signs the message itself: no separate hash. */
export const SIGNING_HASHES = {
  [JwaSignatureAlgorithm.ES256]: 'sha256',
  [JwaSignatureAlgorithm.ES384]: 'sha384',
  [JwaSignatureAlgorithm.ES512]: 'sha512',
  [JwaSignatureAlgorithm.ES256K]: 'sha256',
  [JwaSignatureAlgorithm.PS256]: 'sha256',
  [JwaSignatureAlgorithm.PS384]: 'sha384',
  [JwaSignatureAlgorithm.PS512]: 'sha512',
  [JwaSignatureAlgorithm.Ed25519]: null,
  [JwaSignatureAlgorithm.Ed448]: null,
};
/**
 * The `crypto.sign`/`verify` options of every supported algorithm; Node ignores the ones that don't apply to the key type.
 * ECDSA: raw r||s signatures. RSA: PSS with a salt as long as the hash (RFC 7518 section 3.5).
 */
export const SIGN_OPTIONS = { dsaEncoding: 'ieee-p1363', padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST };
/** The algorithm a key signs with when it stores no `alg`, by its curve (`crv`) or, for a key without one, its type (`kty`). */
export const KEY_ALGS = {
  'P-256': JwaSignatureAlgorithm.ES256,
  'P-384': JwaSignatureAlgorithm.ES384,
  'P-521': JwaSignatureAlgorithm.ES512,
  secp256k1: JwaSignatureAlgorithm.ES256K,
  RSA: JwaSignatureAlgorithm.PS256,
  Ed25519: JwaSignatureAlgorithm.Ed25519,
  Ed448: JwaSignatureAlgorithm.Ed448,
};
/** The JWS algorithms we sign with, accept from wallets and advertise in metadata, including what a credential configuration may state in `credential_signing_alg_values_supported`. */
export const SUPPORTED_SIGNING_ALGS = Object.keys(SIGNING_HASHES);
/** The JWE key management algorithm of credential request and response encryption. */
export const ENCRYPTION_ALG = JwaKeyManagementAlgorithm.ECDH_ES;
/** How a request-encryption key is published: `alg` and `use` of its JWK. */
export const ENCRYPTION_USAGE = { alg: ENCRYPTION_ALG, use: 'enc' };
/** The JWE content encryption algorithms we accept and advertise. */
export const ENCRYPTION_ENCS = [JwaContentEncryptionAlgorithm.A128GCM, JwaContentEncryptionAlgorithm.A256GCM];
/** The credential formats a credential configuration may declare: the ones we can mint. */
export const SUPPORTED_CREDENTIAL_FORMATS = ['dc+sd-jwt'];
/** Defaults of the optional lifetimes of the Issuer Configuration. */
export const DEFAULT_LIFETIMES = {
  accessTokenTtlSeconds: 300,
  nonceTtlSeconds: 300,
  walletAttestationMaxLifetimeSeconds: 86400,
  keyAttestationMaxAgeSeconds: 300,
};
