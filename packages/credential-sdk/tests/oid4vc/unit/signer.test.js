import { createPublicKey, verify } from 'node:crypto';
import { base64UrlToUint8Array } from '@owf/identity-common';
import { createSigner } from '../../../src/oid4vc/signer.js';
import { loadKeyPair } from '../../../src/oid4vc/key.js';
import { jwkSigner, eudiPidSigner } from '../support/helpers.js';
import { createMemoryRepositories } from '../support/memory-repositories.js';

describe('signer.signJws', () => {
  it('signs and returns the key that signed', async () => {
    const configs = [eudiPidSigner(), jwkSigner()];
    const { keys } = createMemoryRepositories();
    const input = { signingInputBytes: new TextEncoder().encode('a.b') };
    for (const config of configs) {
      // eslint-disable-next-line no-await-in-loop
      const keyPair = await loadKeyPair(keys, config.keyRef);
      const signer = createSigner(keyPair, config);
      // eslint-disable-next-line no-await-in-loop
      const { signature, signerJwk } = await signer.signJws(signer.description, input);
      expect(verify('sha256', input.signingInputBytes, { key: createPublicKey({ key: signerJwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, base64UrlToUint8Array(signature))).toBe(true);
    }
  });
});
