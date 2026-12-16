import { generateKeyPairSync } from 'node:crypto';
import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { checkKeyAttestation } from '../../../src/oid4vc/key-attestation.js';

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });

describe('checkKeyAttestation', () => {
  const now = new Date();
  const proofFor = (attestedKeys) => ({
    header: { alg: 'ES256' },
    keyAttestation: { header: { alg: 'ES256' }, payload: { iat: now.getTime() / 1000, nonce: 'n', attested_keys: attestedKeys } },
  });

  it('tells distinct keys apart whatever their type', async () => {
    const keys = [rsa(), rsa()];
    await expect(checkKeyAttestation(proofFor(keys), 'n', now, 300, ['ES256'], 2)).resolves.toBeUndefined();
  });

  it('rejects the same key twice, even with different extra members', async () => {
    const key = rsa();
    await expect(checkKeyAttestation(proofFor([key, { ...key, kid: 'x' }]), 'n', now, 300, ['ES256'], 2))
      .rejects.toMatchObject({ errorResponse: { error: Oauth2ErrorCodes.InvalidProof } });
  });
});
