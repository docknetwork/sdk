import { parseTrustAnchors, verifyX5cChain } from '../../../src/oid4vc/verify-x5c-chain.js';
import { generatedChain, issueCertificate } from '../support/generated-chain.js';

describe('verifyX5cChain leaf key usage', () => {
  const verify = async (keyUsage) => {
    const { caPem, leafX5c } = await generatedChain(keyUsage);
    return verifyX5cChain(leafX5c, { trustAnchors: parseTrustAnchors([caPem]) });
  };

  it('accepts a leaf with digitalSignature', async () => {
    await expect(verify('digitalSignature')).resolves.toBeUndefined();
  });

  it('rejects a leaf with key usage but no digitalSignature', async () => {
    await expect(verify('keyCertSign')).rejects.toThrow();
  });

  it('accepts a leaf without a key usage extension', async () => {
    await expect(verify(undefined)).resolves.toBeUndefined();
  });
});

describe('verifyX5cChain leaf binding', () => {
  it('rejects an untrusted leaf wrapped around a trusted certificate', async () => {
    const trusted = await generatedChain('digitalSignature');
    const [evil] = (await generatedChain('digitalSignature')).leafX5c;
    const x5c = [evil, trusted.leafX5c[0], evil];
    await expect(verifyX5cChain(x5c, { trustAnchors: parseTrustAnchors([trusted.caPem]) })).rejects.toThrow();
  });

  it('rejects a trusted non-root signer when the validated path starts at a root listed after it', async () => {
    const otherRoot = await issueCertificate('Test Other Root');
    const signer = await issueCertificate('Test Trusted Signer', { issuer: otherRoot });
    const unrelated = await issueCertificate('Test Unrelated Root');
    const trustAnchors = parseTrustAnchors([signer.pem, unrelated.pem]);
    await expect(verifyX5cChain([signer.x5c], { trustAnchors })).rejects.toThrow();
  });
});

describe('verifyX5cChain path validation', () => {
  it('rejects a chain under another root', async () => {
    const { leafX5c } = await generatedChain('digitalSignature');
    const other = await generatedChain('digitalSignature');
    await expect(verifyX5cChain(leafX5c, { trustAnchors: parseTrustAnchors([other.caPem]) })).rejects.toThrow();
  });

  it.each([
    ['expired', new Date('2030-01-01T00:00:00Z')],
    ['not yet valid', new Date('2020-01-01T00:00:00Z')],
  ])('rejects a chain that is %s at now', async (_state, now) => {
    const validAt = new Date('2025-01-01T00:00:00Z');
    const { caPem, leafX5c } = await generatedChain('digitalSignature', 'P-256', [validAt]);
    const trustAnchors = parseTrustAnchors([caPem]);
    await expect(verifyX5cChain(leafX5c, { trustAnchors, now: validAt })).resolves.toBeUndefined();
    await expect(verifyX5cChain(leafX5c, { trustAnchors, now })).rejects.toThrow();
  });

  it('accepts a leaf under a CA intermediate', async () => {
    const root = await issueCertificate('Test Root');
    const intermediate = await issueCertificate('Test Intermediate', { issuer: root });
    const leaf = await issueCertificate('Test Leaf', { issuer: intermediate, ca: false });
    await expect(verifyX5cChain([leaf.x5c, intermediate.x5c], { trustAnchors: parseTrustAnchors([root.pem]) })).resolves.toBeUndefined();
  });

  it('rejects a leaf under an intermediate that has expired', async () => {
    const then = new Date('2025-01-01T00:00:00Z');
    const validAt = [then, new Date()];
    const root = await issueCertificate('Test Lasting Root', { validAt });
    const intermediate = await issueCertificate('Test Lapsed Intermediate', { issuer: root, validAt: [then] });
    const leaf = await issueCertificate('Test Lasting Leaf', { issuer: intermediate, ca: false, validAt });
    const x5c = [leaf.x5c, intermediate.x5c];
    const trustAnchors = parseTrustAnchors([root.pem]);
    await expect(verifyX5cChain(x5c, { trustAnchors, now: then })).resolves.toBeUndefined();
    await expect(verifyX5cChain(x5c, { trustAnchors })).rejects.toThrow();
  });

  it('rejects a leaf under an intermediate that is not a CA', async () => {
    const root = await issueCertificate('Test Root');
    const intermediate = await issueCertificate('Test Intermediate', { issuer: root, ca: false });
    const leaf = await issueCertificate('Test Leaf', { issuer: intermediate, ca: false });
    await expect(verifyX5cChain([leaf.x5c, intermediate.x5c], { trustAnchors: parseTrustAnchors([root.pem]) })).rejects.toThrow();
  });
});

describe('verifyX5cChain with enforceHaipX5cRules on', () => {
  let root;
  let leaf;
  let options;
  beforeAll(async () => {
    root = await issueCertificate('Test Root');
    leaf = await issueCertificate('Test Leaf', { issuer: root, ca: false });
    options = { trustAnchors: parseTrustAnchors([root.pem]), enforceHaipX5cRules: true };
  });

  it('accepts a list without the trust anchor', async () => {
    await expect(verifyX5cChain([leaf.x5c], options)).resolves.toBeUndefined();
  });

  it('refuses a list with the trust anchor', async () => {
    await expect(verifyX5cChain([leaf.x5c, root.x5c], options)).rejects.toThrow();
  });
});

const verifyList = (certificates, trustAnchor) => verifyX5cChain(
  certificates.map((certificate) => certificate.x5c),
  { trustAnchors: parseTrustAnchors([trustAnchor.pem]) },
);

describe('verifyX5cChain list order', () => {
  let root;
  let intermediate;
  let leaf;
  beforeAll(async () => {
    root = await issueCertificate('Test Root');
    intermediate = await issueCertificate('Test Intermediate', { issuer: root });
    leaf = await issueCertificate('Test Leaf', { issuer: intermediate, ca: false });
  });

  it('accepts a list that ends with the trusted root', async () => {
    await expect(verifyList([leaf, intermediate, root], root)).resolves.toBeUndefined();
  });

  it('accepts a leaf alone when its intermediate is trusted', async () => {
    await expect(verifyList([leaf], intermediate)).resolves.toBeUndefined();
  });

  it('ignores certificates after the trusted one', async () => {
    await expect(verifyList([leaf, intermediate, root], intermediate)).resolves.toBeUndefined();
  });

  it('accepts the trusted root in a version signed by another root', async () => {
    const otherRoot = await issueCertificate('Test Other Root');
    const crossSignedRoot = await issueCertificate('Test Root', { issuer: otherRoot, key: root.key });
    await expect(verifyList([leaf, intermediate, crossSignedRoot], root)).resolves.toBeUndefined();
  });

  it('accepts a renewed version of the trusted intermediate', async () => {
    const renewed = await issueCertificate('Test Intermediate', { issuer: root, key: intermediate.key });
    await expect(verifyList([leaf, renewed], intermediate)).resolves.toBeUndefined();
  });

  it('refuses a list in the wrong order', async () => {
    await expect(verifyList([leaf, root, intermediate], root)).rejects.toThrow();
  });

  it('refuses three certificates that issued each other in a circle', async () => {
    const a = await issueCertificate('A');
    const b = await issueCertificate('B');
    const c = await issueCertificate('C');
    const leafFromA = await issueCertificate('Test Leaf', { issuer: a, ca: false });
    const aFromB = await issueCertificate('A', { issuer: b, key: a.key });
    const bFromC = await issueCertificate('B', { issuer: c, key: b.key });
    const cFromA = await issueCertificate('C', { issuer: a, key: c.key });
    await expect(verifyList([leafFromA, aFromB, bFromC, cFromA], root)).rejects.toThrow();
  });
});

describe('verifyX5cChain self-signed signer', () => {
  it('is refused, even when it is the trust anchor', async () => {
    const signer = await issueCertificate('Test Signer');
    await expect(verifyList([signer], signer)).rejects.toThrow();
  });

  it('is refused when it is a renewed version of the trust anchor', async () => {
    const signer = await issueCertificate('Test Signer');
    const renewed = await issueCertificate('Test Signer', { key: signer.key });
    await expect(verifyList([renewed], signer)).rejects.toThrow();
  });
});

describe('verifyX5cChain with maxX5cLength', () => {
  let trustAnchors;
  let x5c;
  beforeAll(async () => {
    const root = await issueCertificate('Test Root');
    const intermediate = await issueCertificate('Test Intermediate', { issuer: root });
    const leaf = await issueCertificate('Test Leaf', { issuer: intermediate, ca: false });
    trustAnchors = parseTrustAnchors([root.pem]);
    x5c = [leaf.x5c, intermediate.x5c];
  });

  it('accepts a list exactly as long as the limit', async () => {
    await expect(verifyX5cChain(x5c, { trustAnchors, maxX5cLength: 2 })).resolves.toBeUndefined();
  });

  it('refuses a list with one certificate more than the limit', async () => {
    await expect(verifyX5cChain(x5c, { trustAnchors, maxX5cLength: 1 })).rejects.toThrow();
  });

  it('refuses a list that is too long before parsing it', async () => {
    await expect(verifyX5cChain(['not', 'certificates'], { trustAnchors, maxX5cLength: 1 })).rejects.toThrow(RangeError);
  });
});
