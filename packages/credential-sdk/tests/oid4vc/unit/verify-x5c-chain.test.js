import { parseTrustAnchors, verifyX5cChain } from '../../../src/oid4vc/verify-x5c-chain.js';
import { generatedChain } from '../support/generated-chain.js';

describe('verifyX5cChain leaf key usage', () => {
  const verify = async (keyUsage) => {
    const { caPem, leafX5c } = await generatedChain(keyUsage);
    return verifyX5cChain(leafX5c, { trustAnchors: parseTrustAnchors([caPem]) });
  };

  it('accepts a leaf with digitalSignature', async () => {
    await expect(verify('digitalSignature')).resolves.toMatchObject({ publicJwk: { kty: 'EC' } });
  });

  it('rejects a leaf with key usage but no digitalSignature', async () => {
    await expect(verify('keyCertSign')).rejects.toThrow();
  });

  it('accepts a leaf without a key usage extension', async () => {
    await expect(verify(undefined)).resolves.toMatchObject({ publicJwk: { kty: 'EC' } });
  });
});
