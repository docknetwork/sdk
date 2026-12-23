import { X509Certificate } from 'node:crypto';
import { parseCertificate, toDer } from '@owf/x509';
import * as pkijs from 'pkijs';

const toPkijs = (cert) => pkijs.Certificate.fromBER(cert.raw);

/** The candidates that issued `certificate`, by name and signature; one PKIjs cannot check did not issue it. */
const issuersAmong = async (candidates, certificate) => {
  const issued = await Promise.all(candidates.map(async (candidate) => {
    if (!certificate.issuer.isEqual(candidate.subject)) return false;
    try {
      return await certificate.verify(candidate);
    } catch {
      return false;
    }
  }));
  return candidates.filter((_, i) => issued[i]);
};

/** @typedef {{ certificate: pkijs.Certificate, fingerprint256: string }} TrustAnchor */

/**
 * Parses trust anchors once, for repeated `verifyX5cChain` calls: decoded for the chain engine. Being a CA
 * is checked once, when the Issuer Configuration is saved.
 * @param {string[]} pems CA certificates as PEM strings (base64 DER also works).
 * @returns {Array<TrustAnchor>}
 */
export const parseTrustAnchors = (pems) => pems.map((pem) => {
  const cert = new X509Certificate(toDer(pem));
  return { certificate: toPkijs(cert), fingerprint256: cert.fingerprint256 };
});

/**
 * Checks that `x5c` leads from the signer's certificate, `x5c[0]`, to a trust anchor at `now`, and throws when it
 * does not. Callers may then trust the key of `x5c[0]`: it may sign (RFC 5280 key usage) and is not self-signed.
 *
 * The issuer of a certificate is a trust anchor or else the next one in `x5c` (RFC 7515 §4.1.6). Searching only
 * forward matters: PKIjs's own search never ends when certificates vouch for each other. PKIjs is given only `x5c[0]`,
 * because it compares all the certificates it is given with each other, which takes seconds on a long list.
 *
 * @param {string[]} x5c Standard base64 DER certificates, leaf first.
 * @param {object} options
 * @param {Array<TrustAnchor>} options.trustAnchors CA certificates, as parsed by `parseTrustAnchors`.
 * @param {boolean} [options.enforceHaipX5cRules]
 * @param {number} [options.maxX5cLength] The most certificates `x5c` may hold.
 * @param {Date} [options.now] Validation time, defaults to the current time.
 */
export async function verifyX5cChain(x5c, {
  trustAnchors, enforceHaipX5cRules, maxX5cLength, now = new Date(),
}) {
  if (!Array.isArray(x5c) || x5c.length === 0) throw new Error('x5c must be a non-empty array');
  if (x5c.length > maxX5cLength) throw new RangeError(`x5c has more certificates than maxX5cLength (${maxX5cLength}) allows`);
  const chain = x5c.map((cert) => new X509Certificate(toDer(cert)));
  if (trustAnchors.length === 0) throw new Error('no trust anchors configured');

  const sentFingerprints = chain.map((cert) => cert.fingerprint256);
  if (enforceHaipX5cRules && trustAnchors.some((anchor) => sentFingerprints.includes(anchor.fingerprint256))) {
    throw new Error('enforceHaipX5cRules: x5c must not contain a Trust Anchor certificate');
  }

  const [leaf] = chain;
  if (leaf.subject === leaf.issuer && leaf.verify(leaf.publicKey)) throw new Error('the signer certificate is self-signed');

  const { keyUsage } = parseCertificate(leaf.raw);
  if (keyUsage && !keyUsage.includes('digitalSignature')) {
    throw new Error('leaf certificate lacks the digitalSignature key usage');
  }

  const certs = chain.map(toPkijs);
  const trustedCerts = trustAnchors.map((a) => a.certificate);
  const findIssuer = async (certificate) => {
    const anchors = await issuersAmong(trustedCerts, certificate);
    if (anchors.length > 0) return anchors;
    const next = certs.indexOf(certificate) + 1;
    return issuersAmong(certs.slice(next, next + 1), certificate);
  };
  const engine = new pkijs.CertificateChainValidationEngine({
    trustedCerts,
    certs: [certs[0]],
    checkDate: now,
    findIssuer,
  });
  const { result, resultMessage, certificatePath } = await engine.verify();
  if (!result) throw new Error(`x5c chain validation failed: ${resultMessage}`);
  if (certificatePath[0] !== certs[0]) {
    throw new Error('x5c chain validation failed: the validated path does not start at x5c[0]');
  }
}
