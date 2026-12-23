import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync,
} from 'node:crypto';
import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { toDer } from '@owf/x509';
import {
  calculateJwkThumbprint, compactVerify, decodeProtectedHeader, exportJWK, importX509,
} from 'jose';
import { SdJwtVcInstance } from '@sd-jwt/sd-jwt-vc';

import { EUDI_PID_SIGNER_PEM, OTHER_ROOT_PEM, WALLET_PROVIDER_LEAF_PEM } from '../support/fixtures.js';
import {
  PID_CONFIGURATION_ID, REQUEST_ENCRYPTION_KEY_REF, newKeyRef, EUDI_PID_SIGNER_KEY_REF, newKey, now, nowSec, pemKeyRef, testKeys, eudiPidSigner, walletProvider,
} from '../support/helpers.js';
import { generatedChain } from '../support/generated-chain.js';
import { Oauth2ServerErrorResponseError } from '../../../src/oid4vc/index.js';
import { buildIssuer, override } from '../support/memory-repositories.js';
import { build as buildTokenRequest } from './token-request.js';
import {
  ISSUER, build, claims, config, createRepositories, jwtPart, receivePid, receivePids, rejection,
} from './credential-request.js';

const SD = '_sd';
const OTHER_CONFIGURATION_ID = 'urn:other:1';

describe('issuer.handleCredentialRequest', () => {
  it('answers a valid JWE request with a PID bound to the attested key', async () => {
    const {
      call, repositories, attested, responseKey,
    } = await build();
    const pid = await receivePid(await call(), responseKey);

    const signerKey = await importX509(EUDI_PID_SIGNER_PEM, 'ES256');
    const sdJwt = new SdJwtVcInstance({
      hasher: (d, alg) => createHash(alg.replace('-', '')).update(d).digest(),
      verifier: async (data, sig) => {
        await compactVerify(`${data}.${sig}`, signerKey);
        return true;
      },
    });
    expect(pid.endsWith('~')).toBe(true);
    await sdJwt.verify(pid, { currentDate: nowSec });
    const { header, payload } = (await sdJwt.decode(pid)).jwt;
    expect(header).toMatchObject({ typ: 'dc+sd-jwt', alg: 'ES256', x5c: [Buffer.from(toDer(EUDI_PID_SIGNER_PEM)).toString('base64')] });
    expect(payload).toMatchObject({
      iss: ISSUER, vct: PID_CONFIGURATION_ID, iat: nowSec, nbf: nowSec, exp: nowSec + 86400, _sd_alg: 'sha-256',
    });
    expect(payload.cnf.jwk).toMatchObject({ x: attested.jwk.x, y: attested.jwk.y });
    expect(payload[SD]).toHaveLength(1);
    expect(await sdJwt.getClaims(pid)).toMatchObject(claims);
    expect(repositories.state.jtis.map((e) => [e.kind, e.jti])).toEqual([['dpop', 'dpop-jti-1']]);
    expect(repositories.state.spentNonces).toEqual(['c-nonce-1']);
    expect(repositories.state.spentSessions).toEqual(['offer-1']);
    expect(repositories.state.keyFetches).toEqual([REQUEST_ENCRYPTION_KEY_REF, EUDI_PID_SIGNER_KEY_REF]);
  });

  it('accepts the access token of a key without a stored kid, published and issued under its thumbprint', async () => {
    const keyRef = newKeyRef({ kid: undefined });
    const tokenConfig = { ...config, accessTokenKeyRef: keyRef };
    const { call: requestToken, walletKey } = await buildTokenRequest({ config: tokenConfig });
    const { access_token: accessToken } = await requestToken();
    const { jwks } = await buildIssuer(tokenConfig, { repositories: createRepositories() });
    const { kid } = jwks.keys[0];
    expect(kid).toBe(await calculateJwkThumbprint(jwks.keys[0]));
    expect(decodeProtectedHeader(accessToken).jwk.kid).toBe(kid);

    const { call, responseKey } = await build({ config: tokenConfig, accessToken, dpopKey: walletKey });
    expect(await receivePid(await call(), responseKey)).toEqual(expect.any(String));
  });

  describe('request-encryption key', () => {
    it.each([
      ['deleted', (data) => data.keys.delete(REQUEST_ENCRYPTION_KEY_REF)],
    ])('fails a key %s after save with a plain error', async (_what, change) => {
      const { call, repositories } = await build();
      change(repositories.data);
      const err = await call().then(() => null, (e) => e);
      expect(err).not.toBeInstanceOf(Oauth2ServerErrorResponseError);
      expect(err).toBeInstanceOf(Error);
      expect(repositories.state.spentNonces).toEqual([]);
    });
  });

  describe('credential key', () => {
    it.each([
      ['deleted', (data) => data.keys.delete(EUDI_PID_SIGNER_KEY_REF)],
    ])('fails a key %s after save with a plain error, spending nothing', async (_what, change) => {
      const { call, repositories } = await build();
      change(repositories.data);
      const err = await call().then(() => null, (e) => e);
      expect(err).not.toBeInstanceOf(Oauth2ServerErrorResponseError);
      expect(err).toBeInstanceOf(Error);
      expect(repositories.state.spentNonces).toEqual([]);
      expect(repositories.state.spentSessions).toEqual([]);
    });

    it('is not fetched for a request that is rejected earlier', async () => {
      const { call, repositories } = await build({ cNonce: 'unknown-nonce' });
      await expect(call()).rejects.toBeInstanceOf(Oauth2ServerErrorResponseError);
      expect(repositories.state.keyFetches).not.toContain(EUDI_PID_SIGNER_KEY_REF);
    });
  });

  it('signs with the chain of the session signer, not an issuer-wide one', async () => {
    const { leafPem, leafKeyPem } = await generatedChain('digitalSignature');
    const credentialSigner = eudiPidSigner({ certificateChainPem: [leafPem], keyRef: pemKeyRef(leafKeyPem) });
    const { call, responseKey } = await build({ repositories: createRepositories({ session: { claims, credentialSigner } }) });
    const pid = await receivePid(await call(), responseKey);
    expect(JSON.parse(Buffer.from(pid.split('.')[0], 'base64url')).x5c).toEqual([Buffer.from(toDer(leafPem)).toString('base64')]);
  });

  it('takes the vct of the offered credential configuration', async () => {
    const { call, responseKey } = await build({
      body: { credential_configuration_id: OTHER_CONFIGURATION_ID },
      session: { claims, credentialConfigurationId: OTHER_CONFIGURATION_ID },
    });
    const pid = await receivePid(await call(), responseKey);
    expect(JSON.parse(Buffer.from(pid.split('.')[1], 'base64url')).vct).toBe(OTHER_CONFIGURATION_ID);
  });

  it('issues a credential with no disclosures when the session has no selectivelyDisclosable', async () => {
    const { call, responseKey } = await build({ session: { claims } });
    const pid = await receivePid(await call(), responseKey);
    expect(pid.split('~').slice(1, -1)).toEqual([]);
    expect(jwtPart(pid, 1)[SD]).toBeUndefined();
  });

  it('accepts a proof carrying the attested key as a jwk header', async () => {
    const attested = await newKey();
    const { call } = await build({ attested, proofHeader: { jwk: attested.jwk, kid: undefined } });
    await expect(call()).resolves.toEqual(expect.any(String));
  });

  describe('batch issuance', () => {
    const batchConfig = { ...config, batchSize: 3 };
    const keys = () => Promise.all([newKey(), newKey(), newKey()]);

    it('fetches the request-encryption and credential keys once for the whole batch', async () => {
      const attestedKeys = await keys();
      const { call, repositories } = await build({
        config: batchConfig, attested: attestedKeys[2], attestedKeys: attestedKeys.map((k) => k.jwk), proofHeader: { kid: '2' },
      });
      await call();
      expect(repositories.state.keyFetches).toEqual([REQUEST_ENCRYPTION_KEY_REF, EUDI_PID_SIGNER_KEY_REF]);
    });

    it('signs every PID of the batch with the session signer', async () => {
      const attestedKeys = await keys();
      const { leafPem, leafKeyPem } = await generatedChain('digitalSignature');
      const credentialSigner = eudiPidSigner({ certificateChainPem: [leafPem], keyRef: pemKeyRef(leafKeyPem) });
      const { call, responseKey } = await build({
        config: batchConfig,
        repositories: createRepositories({ session: { claims, credentialSigner } }),
        attested: attestedKeys[2],
        attestedKeys: attestedKeys.map((k) => k.jwk),
        proofHeader: { kid: '2' },
      });
      const pids = await receivePids(await call(), responseKey);
      pids.forEach((pid) => expect(JSON.parse(Buffer.from(pid.split('.')[0], 'base64url')).x5c).toEqual([Buffer.from(toDer(leafPem)).toString('base64')]));
    });

    it('mints one PID per attested key, in key order, each with fresh salts', async () => {
      const attestedKeys = await keys();
      const { call, repositories, responseKey } = await build({
        config: batchConfig, attested: attestedKeys[2], attestedKeys: attestedKeys.map((k) => k.jwk), proofHeader: { kid: '2' },
      });
      const pids = await receivePids(await call(), responseKey);
      expect(pids).toHaveLength(3);
      pids.forEach((pid, i) => expect(jwtPart(pid, 1).cnf.jwk).toMatchObject({ x: attestedKeys[i].jwk.x, y: attestedKeys[i].jwk.y }));
      const digests = pids.flatMap((pid) => jwtPart(pid, 1)[SD]);
      expect(new Set(digests).size).toBe(3);
      const disclosures = pids.map((pid) => pid.split('~')[1]);
      expect(new Set(disclosures).size).toBe(3);
      expect(repositories.state.spentNonces).toEqual(['c-nonce-1']);
      expect(repositories.state.spentSessions).toEqual(['offer-1']);
    });

    it('mints one PID for one attested key', async () => {
      const { call, responseKey, repositories } = await build({ config: batchConfig });
      expect(await receivePids(await call(), responseKey)).toHaveLength(1);
      expect(repositories.state.spentNonces).toEqual(['c-nonce-1']);
    });

    it('rejects more attested keys than the batch size', async () => {
      const attestedKeys = await keys();
      await rejection({
        config: { ...config, batchSize: 2 }, attested: attestedKeys[0], attestedKeys: attestedKeys.map((k) => k.jwk),
      }, Oauth2ErrorCodes.InvalidProof, 400);
    });

    it('rejects duplicate attested keys', async () => {
      const attested = await newKey();
      await rejection({ config: batchConfig, attested, attestedKeys: [attested.jwk, { ...attested.jwk }] }, Oauth2ErrorCodes.InvalidProof, 400);
    });

    it('rejects several jwt proofs', async () => {
      const attestedKeys = await keys();
      const first = await build({
        config: batchConfig, attested: attestedKeys[0], attestedKeys: attestedKeys.map((k) => k.jwk),
      });
      const proofs = [first.body.proofs.jwt[0], first.body.proofs.jwt[0]];
      await rejection({
        config: batchConfig, attested: attestedKeys[0], attestedKeys: attestedKeys.map((k) => k.jwk), proofs,
      }, Oauth2ErrorCodes.InvalidProof, 400);
    });
  });

  it('accepts a proof whose kid selects another attested key', async () => {
    const attestedKeys = [await newKey(), await newKey()];
    const { call } = await build({
      config: { ...config, batchSize: 2 }, attested: attestedKeys[1], attestedKeys: attestedKeys.map((k) => k.jwk), proofHeader: { kid: '1' },
    });
    await expect(call()).resolves.toEqual(expect.any(String));
  });

  it('accepts a proof signed by an attested key whatever its kid says', async () => {
    const attestedKeys = [await newKey(), await newKey()];
    const { call } = await build({
      config: { ...config, batchSize: 2 }, attested: attestedKeys[1], attestedKeys: attestedKeys.map((k) => k.jwk), proofHeader: { kid: 'wallet-key' },
    });
    await expect(call()).resolves.toEqual(expect.any(String));
  });

  it('accepts a proof that names its key by kid under the long media type', async () => {
    const { call } = await build({ proofHeader: { typ: 'application/openid4vci-proof+jwt' } });
    await expect(call()).resolves.toEqual(expect.any(String));
  });

  it('accepts an access token without client_id, with or without a proof iss', async () => {
    const withIss = await build({ noClientId: true });
    await expect(withIss.call()).resolves.toBeDefined();
    const withoutIss = await build({ noClientId: true, proofClaims: { iss: undefined } });
    await expect(withoutIss.call()).resolves.toBeDefined();
  });

  it('rejects a proof iss that differs from the token client_id', () => rejection({ proofClaims: { iss: 'someone-else' } }, Oauth2ErrorCodes.InvalidProof));

  it.each([['no Authorization header', { noAuth: true }], ['a Bearer token', { scheme: 'Bearer' }]])(
    'answers %s with a bare DPoP challenge and no error',
    async (_what, o) => {
      const { call, repositories } = await build(o);
      const err = await call().catch((e) => e);
      expect(err.status).toBe(401);
      expect(err.headers).toEqual({ 'WWW-Authenticate': 'DPoP' });
      expect(err.errorResponse).toEqual({});
      expect(repositories.state.spentNonces).toEqual([]);
      expect(repositories.state.spentSessions).toEqual([]);
    },
  );
  it('rejects a DPoP Authorization header without a token', () => rejection({ accessToken: '' }, Oauth2ErrorCodes.InvalidToken, 401));
  it('rejects a token signed by another key', async () => {
    const other = await newKey();
    await rejection({ accessSigner: { ...(await exportJWK(other.privateKey)), kid: testKeys.get(config.accessTokenKeyRef).kid } }, Oauth2ErrorCodes.InvalidToken, 401);
  });
  it('rejects a token signed by another key carrying its own kid', async () => {
    const other = await newKey();
    await rejection({ accessSigner: { ...(await exportJWK(other.privateKey)), kid: 'other' } }, Oauth2ErrorCodes.InvalidToken, 401);
  });
  it('rejects an expired token', () => rejection({ tokenNow: new Date(now.getTime() - 3600000) }, Oauth2ErrorCodes.InvalidToken, 401));
  it('rejects a wrong audience', () => rejection({ tokenAud: 'https://other.example' }, Oauth2ErrorCodes.InvalidToken, 401));
  it('rejects a wrong issuer', () => rejection({ tokenIss: 'https://other.example' }, Oauth2ErrorCodes.InvalidToken, 401));
  it('rejects a DPoP key other than cnf.jkt', async () => rejection({ cnfKey: await newKey() }, Oauth2ErrorCodes.InvalidDpopProof, 401));
  it('rejects a wrong DPoP ath', () => rejection({ ath: 'AAAA' }, Oauth2ErrorCodes.InvalidDpopProof, 401));
  it('rejects a wrong DPoP htu', () => rejection({ htu: `${ISSUER}/other` }, Oauth2ErrorCodes.InvalidDpopProof, 401));
  it('registers nothing for a DPoP proof the library rejects', async () => {
    const { call, repositories } = await build({ htu: `${ISSUER}/other` });
    await expect(call()).rejects.toMatchObject({ errorResponse: { error: Oauth2ErrorCodes.InvalidDpopProof } });
    expect(repositories.state.jtis).toEqual([]);
  });
  it('rejects a replayed DPoP jti', () => rejection({ registerJti: async () => false }, Oauth2ErrorCodes.InvalidDpopProof, 401));
  it('lets repositories failures through instead of turning them into OAuth errors', async () => {
    const boom = new Error('store down');
    await expect((await build({ registerJti: async () => { throw boom; } })).call()).rejects.toBe(boom);
    const repositories = override(createRepositories(), 'sessions', { get: async () => { throw boom; } });
    await expect((await build({ repositories })).call()).rejects.toBe(boom);
    const spendFails = override(createRepositories(), 'nonces', { spend: async () => { throw boom; } });
    await expect((await build({ repositories: spendFails })).call()).rejects.toBe(boom);
  });

  it('rejects an unknown session', async () => {
    const { call } = await build({ repositories: override(createRepositories(), 'sessions', { get: async () => undefined }) });
    await expect(call()).rejects.toMatchObject({ errorResponse: { error: Oauth2ErrorCodes.InvalidToken }, status: 401 });
  });
  it('rejects a credential configuration the session was not offered, spending nothing', async () => {
    const { call, repositories } = await build({ body: { credential_configuration_id: OTHER_CONFIGURATION_ID } });
    await expect(call()).rejects.toMatchObject({ errorResponse: { error: Oauth2ErrorCodes.InsufficientScope }, status: 403 });
    expect(repositories.state.spentNonces).toEqual([]);
    expect(repositories.state.spentSessions).toEqual([]);
  });
  it('rejects an unknown c_nonce', () => rejection({ repositories: override(createRepositories(), 'nonces', { get: async () => undefined }) }, Oauth2ErrorCodes.InvalidNonce, 400));
  it.each([['after', -1000], ['at', 0]])('rejects a c_nonce %s its expiry', (_when, offsetMs) => rejection({
    repositories: override(createRepositories(), 'nonces', { get: async () => ({ expiresAt: new Date(now.getTime() + offsetMs) }) }),
  }, Oauth2ErrorCodes.InvalidNonce, 400));
  it('accepts a c_nonce 1 ms before its expiry', async () => {
    const repositories = createRepositories();
    repositories.data.nonces.set('c-nonce-1', { expiresAt: new Date(now.getTime() + 1) });
    await expect((await build({ repositories })).call()).resolves.toBeDefined();
  });

  it('spends the session once: a replayed request is invalid_token', async () => {
    const repositories = createRepositories();
    await expect((await build({ repositories })).call()).resolves.toBeDefined();
    const err = await (await build({ repositories, dpopJti: 'dpop-jti-2' })).call().catch((e) => e);
    expect(err.errorResponse.error).toBe(Oauth2ErrorCodes.InvalidToken);
    expect(repositories.state.spentNonces).toEqual(['c-nonce-1']);
  });
  it('answers a lost nonce race like an unknown nonce and spends no session', async () => {
    const repositories = override(createRepositories(), 'nonces', { spend: async () => false });
    const err = await (await build({ repositories })).call().catch((e) => e);
    expect(err.errorResponse.error).toBe(Oauth2ErrorCodes.InvalidNonce);
    expect(repositories.state.spentSessions).toEqual([]);
  });
  it('answers a lost session race like an unknown session', async () => {
    const repositories = override(createRepositories(), 'sessions', { spend: async () => false });
    const err = await (await build({ repositories })).call().catch((e) => e);
    expect(err).toMatchObject({ errorResponse: { error: Oauth2ErrorCodes.InvalidToken }, status: 401, headers: { 'WWW-Authenticate': 'DPoP error="invalid_token"' } });
  });

  it('rejects a missing Key Attestation as invalid_proof', async () => {
    const attested = await newKey();
    await rejection({ attested, noAttestation: true, proofHeader: { jwk: attested.jwk, kid: undefined } }, Oauth2ErrorCodes.InvalidProof, 400);
  });
  it('rejects a proof signed with an algorithm outside walletSigningAlgs', async () => {
    await rejection({ config: { ...config, walletSigningAlgs: ['ES256'] }, attested: await newKey('ES384'), proofAlg: 'ES384' }, Oauth2ErrorCodes.InvalidProof, 400);
  });
  it('rejects skipping the Key Attestation by naming a configuration that does not require it', async () => {
    const unattested = { ...config.credentialConfigurations[OTHER_CONFIGURATION_ID], keyAttestationRequired: false };
    const mixed = { ...config, credentialConfigurations: { ...config.credentialConfigurations, [OTHER_CONFIGURATION_ID]: unattested } };
    const attested = await newKey();
    await rejection({
      config: mixed,
      body: { credential_configuration_id: OTHER_CONFIGURATION_ID },
      attested,
      noAttestation: true,
      proofHeader: { jwk: attested.jwk, kid: undefined },
    }, Oauth2ErrorCodes.InsufficientScope, 403);
  });
  describe('Key Attestation not required', () => {
    const configurationsWith = (keyAttestationRequired) => ({
      [PID_CONFIGURATION_ID]: { ...config.credentialConfigurations[PID_CONFIGURATION_ID], keyAttestationRequired },
    });
    const optional = { ...config, credentialConfigurations: configurationsWith(false) };
    const unsupported = { ...optional, keyAttestation: undefined };
    const ownKey = async () => {
      const attested = await newKey();
      return { attested, noAttestation: true, proofHeader: { jwk: attested.jwk, kid: undefined } };
    };
    const boundTo = async (o) => {
      const { call, responseKey } = await build(o);
      const { cnf } = jwtPart(await receivePid(await call(), responseKey), 1);
      return cnf.jwk;
    };

    it('verifies a Key Attestation that is sent', async () => {
      const { call } = await build({ config: optional });
      await expect(call()).resolves.toEqual(expect.any(String));
    });
    it('rejects a Key Attestation that does not verify', () => rejection({ config: optional, attestationNonce: 'other' }, Oauth2ErrorCodes.InvalidProof));
    it('binds the credential to the proof jwk when there is no Key Attestation', async () => {
      const o = await ownKey();
      expect(await boundTo({ ...o, config: optional })).toMatchObject({ x: o.attested.jwk.x, y: o.attested.jwk.y });
    });
    it('rejects a proof that names its key only by kid and has no Key Attestation', async () => {
      await rejection({ config: optional, noAttestation: true }, Oauth2ErrorCodes.InvalidProof, 400);
    });
    it('rejects a Key Attestation when no Key Attestation Trust Anchors are configured', async () => {
      await rejection({ config: unsupported }, Oauth2ErrorCodes.InvalidProof, 400);
    });
    it('rejects a proof whose header is not JSON as invalid_proof when no Key Attestation Trust Anchors are configured', async () => {
      const payload = Buffer.from(JSON.stringify({ nonce: 'c-nonce-1' })).toString('base64url');
      const proof = `${Buffer.from('not-json').toString('base64url')}.${payload}.c2ln`;
      await rejection({ config: unsupported, proofs: [proof] }, Oauth2ErrorCodes.InvalidProof, 400);
    });
    it('binds the credential to the proof jwk when no Key Attestation Trust Anchors are configured', async () => {
      const o = await ownKey();
      expect(await boundTo({ ...o, config: unsupported })).toMatchObject({ x: o.attested.jwk.x, y: o.attested.jwk.y });
    });
  });

  it('rejects a proof that is not a JWT as invalid_proof', () => rejection({ proofs: ['not-a-jwt'] }, Oauth2ErrorCodes.InvalidProof, 400));
  it('rejects a body that is neither JSON nor a JWE as invalid_credential_request', async () => {
    await rejection({ rawBody: 'not.a.jwe' }, Oauth2ErrorCodes.InvalidCredentialRequest, 400);
    await rejection({ rawBody: ['x'] }, Oauth2ErrorCodes.InvalidCredentialRequest, 400);
    await rejection({ rawBody: undefined }, Oauth2ErrorCodes.InvalidCredentialRequest, 400);
    await rejection({ rawBody: '' }, Oauth2ErrorCodes.InvalidCredentialRequest, 400);
  });
  it.each([
    ['without a Key Attestation', 'openid4vci-proof+jwt', true],
    ['alongside a Key Attestation', 'openid4vci-proof+jwt', false],
    ['under the long media type', 'application/openid4vci-proof+jwt', true],
  ])('rejects an x5c proof chaining to a Key Attestation Trust Anchor, %s, as invalid_proof', async (_what, typ, noAttestation) => {
    const publicJwk = createPublicKey(WALLET_PROVIDER_LEAF_PEM).export({ format: 'jwk' });
    const credentialConfigurations = {
      [PID_CONFIGURATION_ID]: { ...config.credentialConfigurations[PID_CONFIGURATION_ID], keyAttestationRequired: false },
    };
    await rejection({
      config: { ...config, credentialConfigurations },
      attested: { jwk: publicJwk, privateKey: walletProvider.key },
      noAttestation,
      proofHeader: { typ, x5c: walletProvider.x5c, kid: undefined },
    }, Oauth2ErrorCodes.InvalidProof, 400);
  });
  it('rejects a key attestation nonce that differs from the proof nonce', () => rejection({ attestationNonce: 'other' }, Oauth2ErrorCodes.InvalidProof));
  it('rejects a key attestation chaining to a wrong anchor', async () => {
    const other = { ...config, keyAttestation: { ...config.keyAttestation, trustAnchors: [OTHER_ROOT_PEM] } };
    await rejection({ config: other }, Oauth2ErrorCodes.InvalidProof);
  });
  it('rejects a jwk-signed key attestation', async () => {
    const attested = await newKey();
    await rejection({
      attested, attestationKey: attested.privateKey, attestationHeader: { x5c: undefined, jwk: attested.jwk },
    }, Oauth2ErrorCodes.InvalidProof);
  });
  it.each([['RS256', 'rsa'], ['EdDSA', 'Ed25519']])('rejects a Key Attestation in the unsupported algorithm %s', async (alg, keyType) => {
    const chain = await generatedChain('digitalSignature', keyType, [now]);
    const keyAttestation = { ...config.keyAttestation, trustAnchors: [chain.caPem] };
    await rejection({
      config: { ...config, keyAttestation }, attestationKey: createPrivateKey(chain.leafKeyPem), attestationHeader: { alg, x5c: chain.leafX5c },
    }, Oauth2ErrorCodes.InvalidProof);
  });
  it('rejects a key attestation older than 300 s', () => rejection({ attestationAge: 400 }, Oauth2ErrorCodes.InvalidProof));
  it('takes the Key Attestation maximum age from the configuration', async () => {
    const limited = { ...config, keyAttestation: { ...config.keyAttestation, maxAgeSeconds: 600 } };
    const { call } = await build({ config: limited, attestationAge: 400 });
    await expect(call()).resolves.toBeDefined();
    await rejection({ config: limited, attestationAge: 700 }, Oauth2ErrorCodes.InvalidProof);
  });
  it('rejects a proof signed by a key that is not attested', async () => {
    const other = await newKey();
    await rejection({ proofKey: other, proofHeader: { jwk: other.jwk, kid: undefined } }, Oauth2ErrorCodes.InvalidProof);
  });
  it('rejects two attested keys', async () => {
    const attested = await newKey();
    await rejection({ attested, attestedKeys: [attested.jwk, (await newKey()).jwk] }, Oauth2ErrorCodes.InvalidProof);
  });
  it('rejects two proofs', () => rejection({ body: { proofs: { jwt: ['e30.e30.c2ln', 'e30.e30.c2ln'] } } }, Oauth2ErrorCodes.InvalidProof));
  it.each(['RS256', 'EdDSA'])('rejects a proof in the unsupported algorithm %s', async (alg) => {
    const attested = await newKey(alg);
    await rejection({ attested, proofAlg: alg }, Oauth2ErrorCodes.InvalidProof);
  });
  it('rejects an unknown credential_configuration_id', () => rejection({ body: { credential_configuration_id: 'urn:nope' } }, Oauth2ErrorCodes.UnknownCredentialConfiguration));
  it('ignores a format sent with the credential_configuration_id', async () => {
    const { call } = await build({ body: { format: 'dc+sd-jwt' } });
    await expect(call()).resolves.toEqual(expect.any(String));
  });
  it('rejects a format without a credential_configuration_id', () => rejection({ body: { credential_configuration_id: undefined, format: 'dc+sd-jwt', vct: PID_CONFIGURATION_ID } }, Oauth2ErrorCodes.InvalidCredentialRequest, 400));
  it('rejects a credential_identifier', () => rejection({ body: { credential_configuration_id: undefined, credential_identifier: 'id-1' } }, Oauth2ErrorCodes.UnknownCredentialIdentifier));
  it('rejects response-encryption parameters in a body that is not encrypted', () => rejection({ jwe: false }, Oauth2ErrorCodes.InvalidEncryptionParameters));
  it('rejects a missing credential_response_encryption', () => rejection({ noResponseEncryption: true }, Oauth2ErrorCodes.InvalidEncryptionParameters));
  describe('response-encryption JWK the issuer cannot encrypt to', () => {
    const ecPrivate = { ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), alg: 'ECDH-ES' };
    const { x: _x, d: _d, ...ecWithoutX } = ecPrivate;
    const publicJwk = (...args) => ({ ...generateKeyPairSync(...args).publicKey.export({ format: 'jwk' }), alg: 'ECDH-ES' });
    it.each([
      ['a private key', ecPrivate],
      ['an EC key without x', ecWithoutX],
      ['a secp256k1 key', publicJwk('ec', { namedCurve: 'secp256k1' })],
      ['an RSA key', publicJwk('rsa', { modulusLength: 2048 })],
      ['an Ed25519 key', publicJwk('ed25519')],
      ['an Ed448 key', publicJwk('ed448')],
      ['a symmetric key', { kty: 'oct', k: Buffer.alloc(32).toString('base64url'), alg: 'ECDH-ES' }],
    ])('rejects %s as invalid_encryption_parameters, spending nothing', (_name, jwk) => rejection(
      { body: { credential_response_encryption: { jwk, enc: 'A128GCM' } } },
      Oauth2ErrorCodes.InvalidEncryptionParameters,
      400,
    ));
  });
  it('rejects a JWE with the wrong kid', () => rejection({ jweHeader: { kid: 'other' } }, Oauth2ErrorCodes.InvalidEncryptionParameters));
  it('rejects a JWE with another alg', () => rejection({ jweHeader: { alg: 'ECDH-ES+A128KW' } }, Oauth2ErrorCodes.InvalidEncryptionParameters));

  describe('disclosure from Claim paths', () => {
    const nested = {
      ...claims, birth_place: { country: 'UK', locality: 'London' }, nationalities: ['GB', 'FR'],
    };
    const disclosuresOf = async (selectivelyDisclosable) => {
      const { call, responseKey } = await build({ repositories: createRepositories({ session: { claims: nested, selectivelyDisclosable } }) });
      const pid = await receivePid(await call(), responseKey);
      return pid.split('~').slice(1, -1).map((d) => {
        const [, ...rest] = JSON.parse(Buffer.from(d, 'base64url'));
        return rest.length === 2 ? rest : [undefined, rest[0]];
      });
    };

    it('discloses nothing when no path is listed', async () => expect(await disclosuresOf([])).toEqual([]));
    it('discloses a top-level Claim', async () => expect(await disclosuresOf([['given_name']])).toEqual([['given_name', 'Ada']]));
    it('discloses a whole object as one Claim', async () => expect(await disclosuresOf([['birth_place']]))
      .toEqual([['birth_place', nested.birth_place]]));
    it('discloses a nested field on its own', async () => expect(await disclosuresOf([['birth_place', 'country']]))
      .toEqual([['country', 'UK']]));
    it('discloses an array element on its own', async () => expect(await disclosuresOf([['nationalities', 1]]))
      .toEqual([[undefined, 'FR']]));
  });
});
