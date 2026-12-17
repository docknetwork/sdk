import { parseTrustAnchors, verifyX5cChain } from '../../../src/oid4vc/verify-x5c-chain.js';
import { generatedChain, generatedChainWithIntermediate } from '../support/generated-chain.js';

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
    const { caPem, x5c } = await generatedChainWithIntermediate(true);
    await expect(verifyX5cChain(x5c, { trustAnchors: parseTrustAnchors([caPem]) })).resolves.toBeUndefined();
  });

  it('rejects a leaf under an intermediate that is not a CA', async () => {
    const { caPem, x5c } = await generatedChainWithIntermediate(false);
    await expect(verifyX5cChain(x5c, { trustAnchors: parseTrustAnchors([caPem]) })).rejects.toThrow();
  });
});
