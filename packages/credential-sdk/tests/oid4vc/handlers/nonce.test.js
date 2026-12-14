import { issuerConfig } from '../support/helpers.js';
import { buildIssuer, createMemoryRepositories, override } from '../support/memory-repositories.js';

describe('issuer.handleNonceRequest', () => {
  it('issues a fresh c_nonce with its lifetime and stores it until it expires', async () => {
    const issued = [];
    const repositories = override(createMemoryRepositories(), 'nonces', { issue: async (n) => { issued.push(n); } });
    const now = new Date('2030-01-01T00:00:00Z');
    const issuer = await buildIssuer(issuerConfig(), { repositories });
    const a = await issuer.handleNonceRequest({ now });
    const b = await issuer.handleNonceRequest({ now });
    expect(a).toEqual({ c_nonce: expect.any(String), c_nonce_expires_in: 300 });
    expect(a.c_nonce).not.toBe(b.c_nonce);
    expect(issued[0]).toEqual({ cNonce: a.c_nonce, expiresAt: new Date('2030-01-01T00:05:00Z') });
  });

  it('uses the configured nonce lifetime', async () => {
    const issued = [];
    const repositories = override(createMemoryRepositories(), 'nonces', { issue: async (n) => { issued.push(n); } });
    const issuer = await buildIssuer(issuerConfig({ nonceTtlSeconds: 60 }), { repositories });
    const response = await issuer.handleNonceRequest({ now: new Date('2030-01-01T00:00:00Z') });
    expect(response.c_nonce_expires_in).toBe(60);
    expect(issued[0].expiresAt).toEqual(new Date('2030-01-01T00:01:00Z'));
  });

  it('lets a repository failure through', async () => {
    const boom = new Error('store down');
    const issuer = await buildIssuer(issuerConfig(), { repositories: override(createMemoryRepositories(), 'nonces', { issue: async () => { throw boom; } }) });
    await expect(issuer.handleNonceRequest({})).rejects.toBe(boom);
  });
});
