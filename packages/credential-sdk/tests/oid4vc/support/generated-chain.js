import {
  generateKeyPairSync, randomBytes, webcrypto,
} from 'node:crypto';
import { createCertificate } from '@owf/x509';

const CA_ALG = { name: 'ECDSA', namedCurve: 'P-256' };

async function buildCertificate({
  cn, spki, issuer, keyUsage, basicConstraints, validAt,
}) {
  return createCertificate({
    subject: [['commonName', cn]],
    subjectPublicKey: spki,
    issuerCertificate: issuer.certificate?.der,
    serialNumber: `01${randomBytes(8).toString('hex')}`,
    notBefore: new Date(Math.min(...validAt.map((d) => d.getTime())) - 86400000),
    notAfter: new Date(Math.max(...validAt.map((d) => d.getTime())) + 86400000),
    signatureAlgorithm: 'ES256',
    basicConstraints,
    keyUsage,
    signer: async (tbs) => new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, issuer.key.privateKey, tbs)),
  });
}

const LEAF_KEYS = {
  rsa: () => generateKeyPairSync('rsa', { modulusLength: 2048 }),
  'rsa-pss': () => generateKeyPairSync('rsa-pss', { modulusLength: 2048 }),
  Ed25519: () => generateKeyPairSync('ed25519'),
  Ed448: () => generateKeyPairSync('ed448'),
};
const generateKey = (type) => LEAF_KEYS[type]?.() ?? generateKeyPairSync('ec', { namedCurve: type });

/**
 * A fresh P-256 CA and a leaf it signed, generated at test time.
 * @param {'digitalSignature'|'keyCertSign'} [keyUsage] The leaf's key usage; omit for a leaf without the extension.
 * @param {string} [leafCurve] The leaf key's curve: `P-256`, `P-384`, `P-521`, `secp256k1`, `Ed25519` or `Ed448`; `rsa` for a 2048-bit RSA key.
 * @param {Date[]} [validAt] Times the chain must be valid at; it is valid from a day before the earliest to a day after the latest.
 * @returns {Promise<{ caPem: string, leafPem: string, leafKeyPem: string, leafX5c: string[] }>}
 */
export async function generatedChain(keyUsage, leafCurve = 'P-256', validAt = [new Date()]) {
  const caKey = await webcrypto.subtle.generateKey(CA_ALG, true, ['sign', 'verify']);
  const leafKey = generateKey(leafCurve);
  const ca = await buildCertificate({
    cn: 'Test CA',
    spki: new Uint8Array(await webcrypto.subtle.exportKey('spki', caKey.publicKey)),
    issuer: { key: caKey },
    basicConstraints: { cA: true },
    validAt,
  });
  const leaf = await buildCertificate({
    cn: 'Test Leaf',
    spki: new Uint8Array(leafKey.publicKey.export({ type: 'spki', format: 'der' })),
    issuer: { key: caKey, certificate: ca },
    keyUsage: keyUsage ? [keyUsage] : [],
    validAt,
  });
  return {
    caPem: ca.pem,
    leafPem: leaf.pem,
    leafKeyPem: leafKey.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    leafX5c: [Buffer.from(leaf.der).toString('base64')],
  };
}

/**
 * A CA certificate whose own key is of the given type, for exercising trust-anchor key checks. @owf/x509 cannot sign
 * with secp256k1, Ed25519 or Ed448, so a P-256 root signs it; only the anchor's subject key matters.
 * @param {string} keyType A `generatedChain` `leafCurve`, `rsa-pss`, or any Node EC curve name such as `brainpoolP256r1`.
 * @returns {Promise<string>} The CA certificate PEM.
 */
export async function generatedCaWithKey(keyType) {
  const root = await webcrypto.subtle.generateKey(CA_ALG, true, ['sign', 'verify']);
  const rootCert = await buildCertificate({
    cn: 'Test Root',
    spki: new Uint8Array(await webcrypto.subtle.exportKey('spki', root.publicKey)),
    issuer: { key: root },
    basicConstraints: { cA: true },
    validAt: [new Date()],
  });
  const cert = await buildCertificate({
    cn: 'Test Anchor',
    spki: new Uint8Array(generateKey(keyType).publicKey.export({ type: 'spki', format: 'der' })),
    issuer: { key: root, certificate: rootCert },
    basicConstraints: { cA: true },
    validAt: [new Date()],
  });
  return cert.pem;
}

/**
 * A fresh P-256 root, an intermediate it signed and a leaf the intermediate signed, all valid now.
 * @param {boolean} intermediateIsCa Whether the intermediate's basic constraints mark it as a CA.
 * @returns {Promise<{ caPem: string, x5c: string[] }>} `x5c` is leaf first, then the intermediate.
 */
export async function generatedChainWithIntermediate(intermediateIsCa) {
  const validAt = [new Date()];
  const spkiOf = async (key) => new Uint8Array(await webcrypto.subtle.exportKey('spki', key.publicKey));
  const rootKey = await webcrypto.subtle.generateKey(CA_ALG, true, ['sign', 'verify']);
  const intermediateKey = await webcrypto.subtle.generateKey(CA_ALG, true, ['sign', 'verify']);
  const leafKey = await webcrypto.subtle.generateKey(CA_ALG, true, ['sign', 'verify']);
  const root = await buildCertificate({
    cn: 'Test Root', spki: await spkiOf(rootKey), issuer: { key: rootKey }, basicConstraints: { cA: true }, validAt,
  });
  const intermediate = await buildCertificate({
    cn: 'Test Intermediate', spki: await spkiOf(intermediateKey), issuer: { key: rootKey, certificate: root }, basicConstraints: { cA: intermediateIsCa }, validAt,
  });
  const leaf = await buildCertificate({
    cn: 'Test Leaf', spki: await spkiOf(leafKey), issuer: { key: intermediateKey, certificate: intermediate }, keyUsage: ['digitalSignature'], validAt,
  });
  return { caPem: root.pem, x5c: [leaf, intermediate].map((cert) => Buffer.from(cert.der).toString('base64')) };
}

export async function issueCertificate(cn, {
  issuer, ca = true, key, validAt = [new Date()],
} = {}) {
  const subjectKey = key ?? await webcrypto.subtle.generateKey(CA_ALG, true, ['sign', 'verify']);
  const certificate = await buildCertificate({
    cn,
    spki: new Uint8Array(await webcrypto.subtle.exportKey('spki', subjectKey.publicKey)),
    issuer: { key: issuer?.key ?? subjectKey, certificate: issuer?.certificate },
    keyUsage: ca ? ['keyCertSign', 'digitalSignature'] : ['digitalSignature'],
    basicConstraints: { cA: ca },
    validAt,
  });
  return {
    key: subjectKey, certificate, pem: certificate.pem, x5c: Buffer.from(certificate.der).toString('base64'),
  };
}
