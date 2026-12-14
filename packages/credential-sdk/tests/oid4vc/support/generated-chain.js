import { KeyObject, randomBytes, webcrypto } from 'node:crypto';
import { createCertificate } from '@owf/x509';

const ALG = { name: 'ECDSA', namedCurve: 'P-256' };

async function buildCertificate({
  cn, key, issuer, keyUsage, basicConstraints,
}) {
  const signer = issuer ?? { key, certificate: undefined };
  return createCertificate({
    subject: [['commonName', cn]],
    subjectPublicKey: new Uint8Array(await webcrypto.subtle.exportKey('spki', key.publicKey)),
    issuerCertificate: signer.certificate?.der,
    serialNumber: `01${randomBytes(8).toString('hex')}`,
    notBefore: new Date(Date.now() - 86400000),
    notAfter: new Date(Date.now() + 86400000),
    signatureAlgorithm: 'ES256',
    basicConstraints,
    keyUsage,
    signer: async (tbs) => new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.key.privateKey, tbs)),
  });
}

/**
 * A fresh CA and a leaf it signed, valid now, generated at test time.
 * @param {'digitalSignature'|'keyCertSign'} [keyUsage] The leaf's key usage; omit for a leaf without the extension.
 * @returns {Promise<{ caPem: string, leafPem: string, leafKeyPem: string, leafX5c: string[] }>}
 */
export async function generatedChain(keyUsage) {
  const caKey = await webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const leafKey = await webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const ca = await buildCertificate({ cn: 'Test CA', key: caKey, basicConstraints: { cA: true } });
  const leaf = await buildCertificate({
    cn: 'Test Leaf',
    key: leafKey,
    issuer: { key: caKey, certificate: ca },
    keyUsage: keyUsage ? [keyUsage] : [],
  });
  return {
    caPem: ca.pem,
    leafPem: leaf.pem,
    leafKeyPem: KeyObject.from(leafKey.privateKey).export({ type: 'pkcs8', format: 'pem' }),
    leafX5c: [Buffer.from(leaf.der).toString('base64')],
  };
}
