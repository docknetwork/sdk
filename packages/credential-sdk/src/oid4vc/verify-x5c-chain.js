import { X509Certificate } from 'node:crypto';
import { parseCertificate } from '@owf/x509';
import * as pkijs from 'pkijs';

/**
 * Reads a certificate given as PEM or standard base64 DER; throws when it is not one.
 * @param {string} cert
 * @returns {X509Certificate}
 */
export const readCertificate = (cert) => new X509Certificate(cert.includes('-----BEGIN') ? cert : Buffer.from(cert, 'base64'));

const toPkijs = (cert) => pkijs.Certificate.fromBER(cert.raw);

/** @typedef {{ certificate: Object }} TrustAnchor A parsed `pkijs.Certificate`. */

/**
 * Parses trust anchors once, for repeated `verifyX5cChain` calls: decoded for the chain engine. Being a CA
 * is checked once, when the Issuer Configuration is saved.
 * @param {string[]} pems CA certificates as PEM strings (base64 DER also works).
 * @returns {Array<TrustAnchor>}
 */
export const parseTrustAnchors = (pems) => pems.map((pem) => ({ certificate: toPkijs(readCertificate(pem)) }));

/**
 * Validates an `x5c` certificate chain against CA anchors at `now`, throwing on any failure. The validated
 * path starts at `x5c[0]`, so callers may trust its key; it must be allowed to sign under RFC 5280 key usage.
 *
 * @param {string[]} x5c Standard base64 DER certificates, leaf first.
 * @param {object} options
 * @param {Array<TrustAnchor>} options.trustAnchors CA certificates, as parsed by `parseTrustAnchors`.
 * @param {Date} [options.now] Validation time, defaults to the current time.
 */
export async function verifyX5cChain(x5c, { trustAnchors, now = new Date() }) {
  if (!Array.isArray(x5c) || x5c.length === 0) throw new Error('x5c must be a non-empty array');
  const chain = x5c.map(readCertificate);
  if (trustAnchors.length === 0) throw new Error('no trust anchors configured');

  const { keyUsage } = parseCertificate(chain[0].raw);
  if (keyUsage && !keyUsage.includes('digitalSignature')) {
    throw new Error('leaf certificate lacks the digitalSignature key usage');
  }

  const certs = chain.map(toPkijs);
  const engine = new pkijs.CertificateChainValidationEngine({
    trustedCerts: trustAnchors.map((a) => a.certificate),
    certs: [...certs].reverse(),
    checkDate: now,
  });
  const { result, resultMessage, certificatePath } = await engine.verify();
  if (!result) throw new Error(`x5c chain validation failed: ${resultMessage}`);
  // pkijs drops duplicate certificates and may validate a path that does not start at x5c[0]; its path holds the objects passed in.
  if (certificatePath[0] !== certs[0]) {
    throw new Error('x5c chain validation failed: the validated path does not start at x5c[0]');
  }
}
