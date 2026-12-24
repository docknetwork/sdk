import { createPrivateKey } from 'node:crypto';
import { Oauth2ErrorCodes, SupportedAuthenticationScheme } from '@openid4vc/oauth2';
import { SignJWT, calculateJwkThumbprint, decodeJwt } from 'jose';

import {
  issuerConfig, newKey, now, nowSec, read, walletProvider,
} from '../support/helpers.js';
import { generatedChain } from '../support/generated-chain.js';
import { CLIENT_ID, dpop, walletAttestation } from '../support/wallet-items.js';
import { Oauth2ServerErrorResponseError } from '../../../src/oid4vc/index.js';
import { override } from '../support/memory-repositories.js';
import {
  ISSUER, TOKEN_URL, build, config, createRepositories, rejection, verifyAccessToken,
} from './token-request.js';

const POP_JTI_KIND = 'client-attestation-pop';
const OTHER_ROOT = read('test-other-root.pem');

describe('issuer.handleTokenRequest', () => {
  it('answers a valid request with a DPoP-bound access token and redeems the code', async () => {
    const { call, repositories, walletKey } = await build();
    const response = await call();
    expect(response).toMatchObject({ token_type: SupportedAuthenticationScheme.DPoP, expires_in: 300 });
    const { payload, protectedHeader } = await verifyAccessToken(response.access_token);
    expect(protectedHeader).toMatchObject({ typ: 'at+jwt', alg: 'ES256' });
    expect(payload).toMatchObject({
      iss: ISSUER, aud: ISSUER, sub: 'offer-1', client_id: CLIENT_ID,
    });
    expect(payload.cnf.jkt).toBe(await calculateJwkThumbprint(walletKey.jwk));
    expect(repositories.state.redeemed).toEqual(['code-1']);
    expect(repositories.state.sessions).toEqual(['offer-1']);
    expect(repositories.state.jtis.map((e) => [e.kind, e.jti])).toEqual([['dpop', 'dpop-jti-1'], [POP_JTI_KIND, 'pop-jti-1']]);
    expect(repositories.state.jtis[1].expiresAt.getTime()).toBe((nowSec + 330) * 1000);
  });

  it('uses the configured access token lifetime', async () => {
    const { call } = await build({ config: { ...config, accessTokenTtlSeconds: 60 } });
    expect(await call()).toMatchObject({ expires_in: 60 });
  });

  it('caps the Wallet Attestation lifetime at the configured value', async () => {
    const limited = { ...config, walletAttestationMaxLifetimeSeconds: 600 };
    await rejection({ config: limited, wiaLifetime: 601 }, Oauth2ErrorCodes.InvalidClient);
    const { call } = await build({ config: limited, wiaLifetime: 600 });
    await expect(call()).resolves.toBeDefined();
  });

  it('rejects a DPoP proof signed with an algorithm outside walletSigningAlgs', async () => {
    await rejection({ config: { ...config, walletSigningAlgs: ['ES384'] } }, Oauth2ErrorCodes.InvalidDpopProof);
  });

  it('rejects a client_id that is not the Wallet Attestation sub', async () => {
    const err = await rejection({ body: { client_id: 'someone-else' } }, Oauth2ErrorCodes.InvalidClient);
    expect(err.status).toBe(401);
  });

  it('signs the access token with the key the Key Repository holds, fetched once', async () => {
    const { call, repositories } = await build();
    await call();
    expect(repositories.state.keyFetches).toEqual([config.accessTokenKeyRef]);
  });

  it.each([
    ['deleted', (data, keyRef) => data.keys.delete(keyRef)],
  ])('fails a key %s after save with a plain error, leaving the code redeemable', async (_what, change) => {
    const { call, repositories } = await build();
    change(repositories.data, config.accessTokenKeyRef);
    const err = await call().then(() => null, (e) => e);
    expect(err).not.toBeInstanceOf(Oauth2ServerErrorResponseError);
    expect(err).toBeInstanceOf(Error);
    expect(repositories.state.redeemed).toEqual([]);
  });

  it('does not fetch the key for a request that is rejected earlier', async () => {
    const { call, repositories } = await build({ body: { 'pre-authorized_code': 'unknown' } });
    await expect(call()).rejects.toBeInstanceOf(Oauth2ServerErrorResponseError);
    expect(repositories.state.keyFetches).toEqual([]);
  });

  it('accepts an offer without an expiry', async () => {
    const { call } = await build({ offer: { expiresAt: undefined } });
    await expect(call()).resolves.toBeDefined();
  });

  it('accepts a tx_code when the offer has one', async () => {
    const { call } = await build({ offer: { txCode: '1234' }, body: { tx_code: '1234' } });
    await expect(call()).resolves.toBeDefined();
  });

  it('rejects an unknown code', () => rejection({ body: { 'pre-authorized_code': 'nope' } }, Oauth2ErrorCodes.InvalidGrant));
  it('rejects an expired offer', () => rejection({ offer: { expiresAt: new Date(now.getTime() - 1000) } }, Oauth2ErrorCodes.InvalidGrant));
  it('rejects a wrong tx_code', () => rejection({ offer: { txCode: '1234' }, body: { tx_code: '9999' } }, Oauth2ErrorCodes.InvalidGrant));
  it('rejects a tx_code the offer does not have', () => rejection({ body: { tx_code: '1234' } }, Oauth2ErrorCodes.InvalidRequest));
  it('rejects a missing required tx_code', () => rejection({ offer: { txCode: '1234' } }, Oauth2ErrorCodes.InvalidRequest));
  it('rejects a wrong grant type', () => rejection({ body: { grant_type: 'authorization_code', code: 'x' } }, Oauth2ErrorCodes.UnsupportedGrantType));
  it('rejects a body without a grant type', () => rejection({ rawBody: { client_id: 'x' } }, Oauth2ErrorCodes.InvalidRequest));
  it.each([undefined, null, 'a=b', []])('rejects a body that is not a form object (%j)', (body) => rejection({ rawBody: body }, Oauth2ErrorCodes.InvalidRequest));

  describe('Wallet Attestation providers', () => {
    const withProviders = (providers, extra) => {
      const { walletAttestationProviders: _providers, ...anchors } = config.trustAnchors;
      return issuerConfig({
        signedMetadata: false,
        walletAttestationRequired: undefined,
        trustAnchors: { ...anchors, ...(providers && { walletAttestationProviders: providers }) },
        ...extra,
      });
    };
    const notConfigured = withProviders();
    const optional = withProviders(config.trustAnchors.walletAttestationProviders);

    it('ignores the attestation headers when not configured: no checks, no jti, no client_id', async () => {
      const { call, repositories } = await build({ config: notConfigured, wia: 'not-a-jwt', pop: 'not-a-jwt' });
      const { access_token: accessToken } = await call();
      expect(decodeJwt(accessToken)).not.toHaveProperty('client_id');
      expect(repositories.state.jtis.map((e) => e.kind)).toEqual(['dpop']);
    });

    it('accepts a request without attestation when not configured', async () => {
      const { call } = await build({ config: notConfigured, noWia: true, noPop: true });
      await expect(call()).resolves.toMatchObject({ token_type: SupportedAuthenticationScheme.DPoP });
    });

    it('accepts a missing attestation when configured but not required, without a client_id', async () => {
      const { call } = await build({ config: optional, noWia: true, noPop: true });
      const { access_token: accessToken } = await call();
      expect(decodeJwt(accessToken)).not.toHaveProperty('client_id');
    });

    it('verifies a sent attestation when configured but not required', async () => {
      const { call, repositories } = await build({ config: optional });
      const { access_token: accessToken } = await call();
      expect(decodeJwt(accessToken).client_id).toBe(CLIENT_ID);
      expect(repositories.state.jtis.map((e) => e.kind)).toEqual(['dpop', POP_JTI_KIND]);
      await rejection({ config: optional, noIat: true }, Oauth2ErrorCodes.InvalidClient);
      await rejection({ config: optional, noPop: true }, Oauth2ErrorCodes.InvalidClient);
      await rejection({ config: optional, popKey: await newKey() }, Oauth2ErrorCodes.InvalidClient);
      await rejection({ config: optional, registerJti: async ({ kind }) => kind !== POP_JTI_KIND }, Oauth2ErrorCodes.InvalidClient);
    });

    it('rejects an attestation from an unknown provider even when not required', () => {
      const other = withProviders([OTHER_ROOT]);
      return rejection({ config: other }, Oauth2ErrorCodes.InvalidClient);
    });
  });

  it('rejects a missing WIA', () => rejection({ noWia: true, noPop: true }, Oauth2ErrorCodes.InvalidClient));
  it('rejects a missing PoP', () => rejection({ noPop: true }, Oauth2ErrorCodes.InvalidClient));
  it('rejects a missing DPoP', () => rejection({ noDpop: true }, Oauth2ErrorCodes.InvalidDpopProof));
  it('rejects a DPoP header that is not a JWT', () => rejection({ dpop: 'not-a-jwt' }, Oauth2ErrorCodes.InvalidDpopProof));
  it('rejects a WIA header that is not a JWT', () => rejection({ wia: 'not-a-jwt' }, Oauth2ErrorCodes.InvalidClient));
  it('rejects a WIA whose payload is not a Wallet Attestation', async () => {
    const wia = await new SignJWT({ unrelated: true }).setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt', x5c: walletProvider.x5c })
      .sign(await walletProvider.key);
    await rejection({ wia }, Oauth2ErrorCodes.InvalidClient);
  });
  it('rejects a DPoP signed with a malformed jwk', async () => {
    const malformed = await dpop({
      key: await newKey(), htu: TOKEN_URL, now, header: { jwk: { kty: 'EC', crv: 'P-256' } },
    });
    await rejection({ dpop: malformed }, Oauth2ErrorCodes.InvalidDpopProof);
  });

  it('rejects a WIA chaining to a wrong anchor', async () => {
    const other = issuerConfig();
    other.trustAnchors.walletAttestationProviders = [OTHER_ROOT];
    await rejection({ config: other }, Oauth2ErrorCodes.InvalidClient);
  });

  it('rejects a jwk-signed WIA', async () => {
    const walletKey = await newKey();
    const wia = await walletAttestation({
      provider: { key: walletKey.privateKey }, cnfJwk: walletKey.jwk, now, header: { jwk: walletKey.jwk },
    });
    await rejection({ walletKey, wia }, Oauth2ErrorCodes.InvalidClient);
  });

  it('rejects a WIA without iat', () => rejection({ noIat: true }, Oauth2ErrorCodes.InvalidClient));
  it('rejects a WIA living longer than one day', () => rejection({ wiaLifetime: 86401 }, Oauth2ErrorCodes.InvalidClient));
  it('rejects a PoP with the wrong audience', () => rejection({ popAud: 'https://other.example' }, Oauth2ErrorCodes.InvalidClient));
  it('rejects a PoP signed by a key other than cnf', async () => rejection({ popKey: await newKey() }, Oauth2ErrorCodes.InvalidClient));
  it('accepts a DPoP key other than the WIA cnf key, as the EUDI Android reference wallet sends', async () => {
    const dpopKey = await newKey();
    const { call } = await build({ dpopKey });
    const response = await call();
    expect((await verifyAccessToken(response.access_token)).payload.cnf.jkt).toBe(await calculateJwkThumbprint(dpopKey.jwk));
  });
  it('rejects a DPoP with the wrong htu', () => rejection({ htu: 'https://issuer.example/other' }, Oauth2ErrorCodes.InvalidDpopProof));
  it.each(['RS256', 'EdDSA'])('rejects a DPoP in the unsupported algorithm %s', async (alg) => {
    const key = await newKey(alg);
    await rejection({ dpopKey: key, dpopAlg: alg }, Oauth2ErrorCodes.InvalidDpopProof);
  });
  it.each([['RS256', 'rsa'], ['EdDSA', 'Ed25519']])('rejects a Wallet Attestation in the unsupported algorithm %s', async (alg, keyType) => {
    const chain = await generatedChain('digitalSignature', keyType, [now]);
    const walletKey = await newKey();
    const wia = await walletAttestation({
      provider: { x5c: chain.leafX5c, key: createPrivateKey(chain.leafKeyPem) }, cnfJwk: walletKey.jwk, now, header: { alg },
    });
    const trustAnchors = { ...config.trustAnchors, walletAttestationProviders: [chain.caPem] };
    await rejection({ config: { ...config, trustAnchors }, walletKey, wia }, Oauth2ErrorCodes.InvalidClient);
  });
  it.each(['RS256', 'EdDSA'])('rejects a PoP in the unsupported algorithm %s', async (alg) => {
    const key = await newKey(alg);
    await rejection({ popKey: key, popAlg: alg }, Oauth2ErrorCodes.InvalidClient);
  });

  it('rejects a replayed PoP jti', async () => {
    await rejection({ registerJti: async ({ kind }) => kind !== POP_JTI_KIND }, Oauth2ErrorCodes.InvalidClient);
  });

  it('registers nothing for a DPoP proof the library rejects', async () => {
    const { call, repositories } = await build({ htu: 'https://issuer.example/other' });
    await expect(call()).rejects.toMatchObject({ errorResponse: { error: Oauth2ErrorCodes.InvalidDpopProof } });
    expect(repositories.state.jtis).toEqual([]);
  });
  it('rejects a replayed DPoP jti', () => rejection({ registerJti: async ({ kind }) => kind !== 'dpop' }, Oauth2ErrorCodes.InvalidDpopProof));

  it('spends the code once: a second request with fresh proofs is invalid_grant', async () => {
    const repositories = createRepositories();
    await expect((await build({ repositories })).call()).resolves.toBeDefined();
    const err = await (await build({ repositories, popJti: 'pop-2', dpopJti: 'dpop-2' })).call().catch((e) => e);
    expect(err.errorResponse.error).toBe(Oauth2ErrorCodes.InvalidGrant);
    expect(repositories.state.sessions).toEqual(['offer-1']);
  });

  it('answers a lost redeem race like an unknown code and opens no session', async () => {
    const repositories = override(createRepositories(), 'offers', { redeem: async () => undefined });
    const err = await (await build({ repositories })).call().catch((e) => e);
    expect(err.errorResponse.error).toBe(Oauth2ErrorCodes.InvalidGrant);
    expect(repositories.state.sessions).toEqual([]);
  });

  it('leaves the code redeemable after a failed verification', async () => {
    const repositories = createRepositories({ offer: { txCode: '1234' } });
    const bad = await (await build({ repositories, body: { tx_code: '0000' } })).call().catch((e) => e);
    expect(bad.errorResponse.error).toBe(Oauth2ErrorCodes.InvalidGrant);
    expect(repositories.state.redeemed).toEqual([]);
    await expect((await build({
      repositories, body: { tx_code: '1234' }, popJti: 'pop-2', dpopJti: 'dpop-2',
    })).call()).resolves.toBeDefined();
    expect(repositories.state.redeemed).toEqual(['code-1']);
  });

  it('carries no WWW-Authenticate on the token endpoint, where the client does not use the Authorization header', async () => {
    const other = issuerConfig();
    other.trustAnchors.walletAttestationProviders = [OTHER_ROOT];
    const err = await rejection({ config: other }, Oauth2ErrorCodes.InvalidClient);
    expect(err.status).toBe(401);
    expect(err.headers?.['WWW-Authenticate']).toBeUndefined();
  });

  it('lets repositories failures through instead of turning them into OAuth errors', async () => {
    const boom = new Error('repositories down');
    await expect((await build({ registerJti: async () => { throw boom; } })).call()).rejects.toBe(boom);
    const repositories = override(createRepositories(), 'offers', { get: async () => { throw boom; } });
    await expect((await build({ repositories })).call()).rejects.toBe(boom);
  });
});
