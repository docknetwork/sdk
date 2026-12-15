import { parseTrustAnchors, verifyX5cChain } from '../../../src/oid4vc/verify-x5c-chain.js';
import { generatedChain } from '../support/generated-chain.js';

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
