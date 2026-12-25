import {
  X509Certificate, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID,
} from 'node:crypto';
import { toDer } from '@owf/x509';
import { exportJWK, generateKeyPair, importPKCS8 } from 'jose';
import {
  EUDI_PID_SIGNER_KEY_PEM, EUDI_PID_SIGNER_PEM, PID_ISSUER_CA_PEM, WALLET_PROVIDER_CA_PEM, WALLET_PROVIDER_LEAF_KEY_PEM, WALLET_PROVIDER_LEAF_PEM,
} from './fixtures.js';

export const dayAfter = (pem) => new Date(new Date(new X509Certificate(pem).validFrom).getTime() + 86400000);

const CHAIN_FIXTURES = [PID_ISSUER_CA_PEM, EUDI_PID_SIGNER_PEM, WALLET_PROVIDER_CA_PEM, WALLET_PROVIDER_LEAF_PEM]
  .map((pem) => new X509Certificate(pem));
/** Test time: a day after the latest `notBefore` of the certificates the tests chain through, so every chain validates. */
export const now = new Date(Math.max(...CHAIN_FIXTURES.map((c) => new Date(c.validFrom).getTime())) + 86400000);
export const nowSec = Math.floor(now.getTime() / 1000);

/** A fresh key pair: the private key for signing or decrypting, the public key as a JWK. */
export const newKey = async (alg = 'ES256') => {
  if (alg === 'ES256K' || alg === 'Ed448') {
    const { privateKey, publicKey } = alg === 'Ed448' ? generateKeyPairSync('ed448') : generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    return { privateKey, jwk: publicKey.export({ format: 'jwk' }) };
  }
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
  return { privateKey, jwk: await exportJWK(publicKey) };
};

/** The test Wallet Provider that signs Wallet Attestations and Key Attestations; `key` is a promise. */
export const walletProvider = {
  x5c: [Buffer.from(toDer(WALLET_PROVIDER_LEAF_PEM)).toString('base64')],
  key: importPKCS8(WALLET_PROVIDER_LEAF_KEY_PEM, 'ES256'),
};
export const x5cWithAnchor = [...walletProvider.x5c, Buffer.from(toDer(WALLET_PROVIDER_CA_PEM)).toString('base64')];

export const ISSUER = 'https://issuer.example';
export const PID_CONFIGURATION_ID = 'urn:eudi:pid:1';
/** Every private JWK the test configs name by Key Reference; each memory Key Repository starts as a copy. */
// eslint-disable-next-line sonarjs/no-unused-collection -- exported and copied by every memory Key Repository
export const testKeys = new Map();

export const EUDI_PID_SIGNER_KEY_REF = 'eudi-pid-signer-key';
const eudiPidSignerPrivateKey = createPrivateKey(EUDI_PID_SIGNER_KEY_PEM);
testKeys.set(EUDI_PID_SIGNER_KEY_REF, eudiPidSignerPrivateKey.export({ format: 'jwk' }));
export const eudiPidSigner = (overrides) => ({
  kind: 'x5c',
  certificateChainPem: [EUDI_PID_SIGNER_PEM],
  keyRef: EUDI_PID_SIGNER_KEY_REF,
  ...overrides,
});
export const signerWithAnchor = eudiPidSigner({ certificateChainPem: [EUDI_PID_SIGNER_PEM, PID_ISSUER_CA_PEM] });

/** A fresh EC P-256 key pair as JWKs; both carry `header`, by default a random `kid`. */
export const newKeyPair = (header) => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const h = { kid: randomUUID(), ...header };
  return {
    privateJwk: { ...privateKey.export({ format: 'jwk' }), ...h },
    publicJwk: { ...publicKey.export({ format: 'jwk' }), ...h },
  };
};

/** The Key Reference of a fresh P-256 key stored in `testKeys`; `header` replaces its default `kid`. */
export const newKeyRef = (header, keyRef = `key-${randomUUID()}`) => {
  testKeys.set(keyRef, newKeyPair(header).privateJwk);
  return keyRef;
};

/** The Key Reference of a PEM private key stored in `testKeys`. */
export const pemKeyRef = (pem, keyRef = `key-${randomUUID()}`, alg) => {
  testKeys.set(keyRef, { ...createPrivateKey(pem).export({ format: 'jwk' }), ...(alg && { alg }) });
  return keyRef;
};

/** The request-encryption key of every test config, and its public JWK as a wallet gets it. */
export const REQUEST_ENCRYPTION_KEY_REF = 'request-encryption-key';
newKeyRef(undefined, REQUEST_ENCRYPTION_KEY_REF);
const requestEncryptionPrivateJwk = testKeys.get(REQUEST_ENCRYPTION_KEY_REF);
export const requestEncryptionPublicJwk = {
  ...createPublicKey(createPrivateKey({ key: requestEncryptionPrivateJwk, format: 'jwk' })).export({ format: 'jwk' }),
  kid: requestEncryptionPrivateJwk.kid,
};

/** Stored `kid` values a Key Repository key must be rejected for. */
export const INVALID_KIDS = ['', 7, null, {}];

/** A `jwk`-kind signer over a fresh P-256 key. */
export const jwkSigner = (header) => ({ kind: 'jwk', keyRef: newKeyRef(header) });

/** A valid issuer config over the fixture signer (a demo PID signer chain under PID Issuer CA 02, the EUDI reference CA). */
export const issuerConfig = (overrides = {}) => ({
  issuerUrl: `${ISSUER}/oid4vc/issuer`,
  metadataSigner: eudiPidSigner(),
  accessTokenKeyRef: newKeyRef(),
  credentialRequestEncryption: { keyRef: REQUEST_ENCRYPTION_KEY_REF, required: true },
  credentialResponseEncryption: { required: true },
  issuerTrustAnchors: [PID_ISSUER_CA_PEM],
  walletAttestation: { trustAnchors: [WALLET_PROVIDER_CA_PEM], required: true },
  keyAttestation: { trustAnchors: [WALLET_PROVIDER_CA_PEM] },
  display: [{ name: 'Test Issuer', locale: 'en', logo: { uri: `${ISSUER}/oid4vc/issuer/logo.png`, alt_text: 'Test logo' } }],
  credentialConfigurations: {
    [PID_CONFIGURATION_ID]: {
      format: 'dc+sd-jwt',
      vct: PID_CONFIGURATION_ID,
      claims: [
        { path: ['family_name'], mandatory: true, display: [{ name: 'Family name', locale: 'en' }] },
        { path: ['birth_place', 'country'], display: [{ name: 'Birth country', locale: 'en' }] },
      ],
      display: [{ name: 'PID', locale: 'en' }],
      validitySeconds: 86400,
      keyAttestationRequired: true,
      credential_signing_alg_values_supported: ['ES256'],
    },
  },
  ...overrides,
});

/** Chain validation time inside the fixture signer's validity. */
export const configNow = dayAfter(EUDI_PID_SIGNER_PEM);
