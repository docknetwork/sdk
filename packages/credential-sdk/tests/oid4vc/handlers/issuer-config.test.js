import { generateKeyPairSync } from 'node:crypto';
import { calculateJwkThumbprint, decodeJwt, decodeProtectedHeader } from 'jose';
import { createIssuer, createIssuerConfig } from '../../../src/oid4vc/index.js';
import { SUPPORTED_SIGNING_ALGS } from '../../../src/oid4vc/constants.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';
import { generatedCaWithKey, generatedChain } from '../support/generated-chain.js';
import {
  INVALID_KIDS, PID_CONFIGURATION_ID, REQUEST_ENCRYPTION_KEY_REF, EUDI_PID_SIGNER_KEY_REF, configNow, issuerConfig, jwkSigner, newKeyPair, newKeyRef, pemKeyRef, read, testKeys, eudiPidSigner,
} from '../support/helpers.js';

const check = (config, keyRepository = createMemoryRepositories().keys) => createIssuerConfig(config, { keyRepository, now: configNow });
const checkNow = (config) => createIssuerConfig(config, { keyRepository: createMemoryRepositories().keys });
const rejects = (config, keyRepository) => expect(check(config, keyRepository)).rejects.toThrow();
const repositoryWith = (keyRef, value) => ({ get: async (ref) => (ref === keyRef ? value : testKeys.get(ref)) });
const unsupportedKey = generateKeyPairSync('x25519').privateKey;
const FORMAT = 'dc+sd-jwt';
const thumbprintOf = (keyRef) => {
  const {
    kty, crv, x, y,
  } = testKeys.get(keyRef);
  return calculateJwkThumbprint({
    kty, crv, x, y,
  });
};

describe('createIssuerConfig', () => {
  describe('IssuerConfig', () => {
    const create = (input = issuerConfig()) => check(input);

    it('keeps every input field, with trust anchors as PEMs', async () => {
      const input = issuerConfig({ batchSize: 3 });
      expect(await create(input)).toMatchObject(input);
    });

    it('derives the metadata documents and jwks', async () => {
      const input = issuerConfig();
      const config = await create(input);
      expect(config.authorizationServerMetadata).toMatchObject({ issuer: input.issuerUrl, token_endpoint: `${input.issuerUrl}/token` });
      expect(config.issuerMetadata).toMatchObject({ credential_issuer: input.issuerUrl, credential_endpoint: `${input.issuerUrl}/credential` });
      expect(decodeJwt(config.signedIssuerMetadata)).toMatchObject({ sub: input.issuerUrl, credential_issuer: input.issuerUrl });
      expect(config).not.toHaveProperty('accessTokenSigner');
      expect(config.jwks).toEqual({
        keys: [expect.objectContaining({ kid: testKeys.get(input.accessTokenKeyRef).kid, use: 'sig', alg: 'ES256' })],
      });
      expect(config.jwks.keys[0].d).toBeUndefined();
    });

    it('has no signed metadata when signing is off', async () => {
      const input = issuerConfig({ metadataSigner: undefined });
      const config = await create(input);
      expect(config.signedIssuerMetadata).toBeUndefined();
    });

    it('drops the signed metadata when a stored config is rebuilt with signing off', async () => {
      const stored = JSON.parse(JSON.stringify(await create()));
      const config = await create({ ...stored, metadataSigner: undefined });
      expect(config.signedIssuerMetadata).toBeUndefined();
    });

    it('holds no private key material', async () => {
      const json = JSON.stringify(await create());
      expect(json).not.toContain('"d":');
      expect(json).not.toContain('PRIVATE KEY');
    });

    it.each([true, false])('is built into an issuer without a single key fetch (signed metadata %s)', async (signed) => {
      const config = await create(issuerConfig(signed ? {} : { metadataSigner: undefined }));
      const repositories = createMemoryRepositories();
      const issuer = createIssuer(JSON.parse(JSON.stringify(config)), { repositories });
      expect(issuer.issuerMetadata).toEqual(config.issuerMetadata);
      expect(issuer.signedIssuerMetadata).toBe(config.signedIssuerMetadata);
      expect(repositories.state.keyFetches).toEqual([]);
    });
  });

  it('accepts a valid config', async () => {
    await expect(check(issuerConfig())).resolves.toBeDefined();
  });

  it.each(['http://issuer.example', 'https://issuer.example/x?a=1', 'https://issuer.example/x#frag', 'not a url'])(
    'rejects issuer URL %s',
    (issuerUrl) => rejects(issuerConfig({ issuerUrl })),
  );

  it.each([['https://issuer.example/', 'https://issuer.example'], ['https://issuer.example/x//', 'https://issuer.example/x']])(
    'drops the trailing slashes of issuer URL %s',
    async (issuerUrl, trimmed) => {
      const config = await check(issuerConfig({ issuerUrl }));
      expect(config.issuerUrl).toBe(trimmed);
      expect(config.authorizationServerMetadata).toMatchObject({ issuer: trimmed, token_endpoint: `${trimmed}/token` });
      expect(config.issuerMetadata).toMatchObject({ credential_issuer: trimmed, credential_endpoint: `${trimmed}/credential` });
    },
  );

  describe('signer keys', () => {
    const slots = ['metadataSigner'];
    const distinctConfig = () => issuerConfig({ metadataSigner: jwkSigner() });
    const withSigner = (config, slot, signer) => ({ ...config, [slot]: signer });

    it.each(slots)('rejects %s key that is not in the repository', (slot) => {
      const config = distinctConfig();
      return rejects(config, repositoryWith(config[slot].keyRef, undefined));
    });

    it.each(slots)('rejects %s key that is not a JWK', (slot) => {
      const config = distinctConfig();
      return rejects(config, repositoryWith(config[slot].keyRef, '-----BEGIN PRIVATE KEY-----'));
    });

    it.each(slots)('rejects a %s key of a type outside the algorithm table', (slot) => {
      const config = distinctConfig();
      return rejects(withSigner(config, slot, { ...config[slot], keyRef: 'x25519' }), repositoryWith('x25519', { ...unsupportedKey.export({ format: 'jwk' }), kid: 'k' }));
    });

    it('rejects a x5c signer whose key does not match its leaf certificate', async () => {
      const mismatched = eudiPidSigner({ keyRef: newKeyRef() });
      await rejects(withSigner(issuerConfig(), 'metadataSigner', mismatched));
    });

    it('rejects a signer without a Key Reference, including the old nested key object', async () => {
      const { keyRef, ...noKeyRef } = eudiPidSigner();
      await rejects(withSigner(issuerConfig(), 'metadataSigner', noKeyRef));
      await rejects(withSigner(issuerConfig(), 'metadataSigner', { ...noKeyRef, key: { keyRef } }));
    });

    it('publishes a jwk metadata signer under its stored kid in the header', async () => {
      const config = await check(issuerConfig({ metadataSigner: jwkSigner({ kid: 'metadata-key' }) }));
      expect(decodeProtectedHeader(config.signedIssuerMetadata).jwk).toMatchObject({ kid: 'metadata-key' });
    });

    it('publishes a jwk metadata signer without a stored kid under its thumbprint', async () => {
      const signer = jwkSigner({ kid: undefined });
      const config = await check(issuerConfig({ metadataSigner: signer }));
      expect(decodeProtectedHeader(config.signedIssuerMetadata).jwk.kid).toBe(await thumbprintOf(signer.keyRef));
    });

    it.each(INVALID_KIDS)('rejects a metadata signer key whose stored kid is %j', (kid) => rejects(issuerConfig({ metadataSigner: jwkSigner({ kid }) })));
    it.each(INVALID_KIDS)('rejects an x5c metadata signer key whose stored kid is %j', (kid) => rejects(
      issuerConfig(), repositoryWith(EUDI_PID_SIGNER_KEY_REF, { ...testKeys.get(EUDI_PID_SIGNER_KEY_REF), kid }),
    ));
  });

  it('does not require a metadata signer, but checks one that is given', async () => {
    await expect(check(issuerConfig({ metadataSigner: undefined }))).resolves.toBeDefined();
    await rejects(issuerConfig({ metadataSigner: null }));
  });

  it('rejects an empty signer certificate chain', () => rejects(issuerConfig({
    metadataSigner: { ...issuerConfig().metadataSigner, certificateChainPem: [] },
  })));

  it('rejects a signer chain that does not validate against the issuer trust anchor', () => rejects(issuerConfig({
    trustAnchors: { ...issuerConfig().trustAnchors, issuer: [read('test-other-root.pem')] },
  })));

  it('rejects an expired signer chain and one not yet valid', async () => {
    await expect(createIssuerConfig(issuerConfig(), { keyRepository: createMemoryRepositories().keys, now: new Date('2040-01-01T00:00:00Z') })).rejects.toThrow();
    await expect(createIssuerConfig(issuerConfig(), { keyRepository: createMemoryRepositories().keys, now: new Date('2020-01-01T00:00:00Z') })).rejects.toThrow();
  });

  describe('signer leaf key usage', () => {
    const withLeaf = async (keyUsage) => {
      const { caPem, leafPem, leafKeyPem } = await generatedChain(keyUsage);
      const leafSigner = eudiPidSigner({ certificateChainPem: [leafPem], keyRef: pemKeyRef(leafKeyPem) });
      return issuerConfig({
        metadataSigner: leafSigner,
        trustAnchors: { ...issuerConfig().trustAnchors, issuer: [caPem] },
      });
    };

    it('accepts digitalSignature', async () => {
      await expect(checkNow(await withLeaf('digitalSignature'))).resolves.toBeDefined();
    });

    it('rejects keyCertSign only', async () => {
      await expect(checkNow(await withLeaf('keyCertSign'))).rejects.toThrow();
    });

    it('accepts no key usage extension', async () => {
      await expect(checkNow(await withLeaf(undefined))).resolves.toBeDefined();
    });
  });

  it('rejects a leaf certificate configured as its own trust anchor', () => rejects(issuerConfig({
    trustAnchors: { ...issuerConfig().trustAnchors, issuer: [read('eudi-pid-signer.pem')] },
  })));

  describe('request-encryption key', () => {
    const publishedKeys = async (keyRepository) => (await check(issuerConfig(), keyRepository)).issuerMetadata.credential_request_encryption.jwks.keys;
    const withKid = (kid) => repositoryWith(REQUEST_ENCRYPTION_KEY_REF, { ...testKeys.get(REQUEST_ENCRYPTION_KEY_REF), kid });

    it('rejects a key that is not in the repository', () => rejects(issuerConfig(), repositoryWith(REQUEST_ENCRYPTION_KEY_REF, undefined)));
    it('rejects a key that is not a JWK', async () => {
      await rejects(issuerConfig(), repositoryWith(REQUEST_ENCRYPTION_KEY_REF, '-----BEGIN PRIVATE KEY-----'));
      await rejects(issuerConfig(), repositoryWith(REQUEST_ENCRYPTION_KEY_REF, unsupportedKey));
    });
    it('rejects the old nested key object', () => rejects(issuerConfig({ credentialRequestEncryption: { key: { keyRef: REQUEST_ENCRYPTION_KEY_REF }, required: true } })));
    it('publishes the stored kid as is', async () => {
      const { kid, x } = testKeys.get(REQUEST_ENCRYPTION_KEY_REF);
      expect(await publishedKeys()).toEqual([expect.objectContaining({
        kid, x, alg: 'ECDH-ES', use: 'enc',
      })]);
    });
    it('publishes a key without a stored kid under its thumbprint', async () => {
      const keys = await publishedKeys(withKid(undefined));
      expect(keys).toEqual([expect.objectContaining({ kid: await thumbprintOf(REQUEST_ENCRYPTION_KEY_REF), use: 'enc' })]);
    });
    it.each(INVALID_KIDS)('rejects a key whose stored kid is %j', (kid) => rejects(issuerConfig(), withKid(kid)));
  });

  describe('encryption setups', () => {
    const setupConfig = (req, res) => issuerConfig({
      credentialRequestEncryption: req === undefined ? undefined : { keyRef: REQUEST_ENCRYPTION_KEY_REF, required: req },
      credentialResponseEncryption: res === undefined ? undefined : { required: res },
    });
    it.each([
      [undefined, undefined], [false, undefined], [true, undefined], [false, false], [true, false], [true, true],
    ])('saves request %s / response %s', (req, res) => expect(check(setupConfig(req, res))).resolves.toBeDefined());
    it.each([
      [undefined, false], [undefined, true], [false, true],
    ])('rejects request %s / response %s', (req, res) => rejects(setupConfig(req, res)));
  });

  it.each([1, 0, -2, 2.5, '3', null])('rejects batchSize %s', (batchSize) => rejects(issuerConfig({ batchSize })));

  it('advertises Batch Issuance only when batchSize is set', async () => {
    const repositories = createMemoryRepositories();
    expect((await buildIssuer(issuerConfig(), { repositories })).issuerMetadata.batch_credential_issuance).toBeUndefined();
    const issuer = await buildIssuer(issuerConfig({ batchSize: 10 }), { repositories });
    expect(issuer.issuerMetadata.batch_credential_issuance).toEqual({ batch_size: 10 });
    expect(decodeJwt(issuer.signedIssuerMetadata).batch_credential_issuance).toEqual({ batch_size: 10 });
  });

  it('rejects an unknown signer kind', async () => {
    await rejects(issuerConfig({ metadataSigner: { ...eudiPidSigner(), kind: 'did' } }));
    await rejects(issuerConfig({ metadataSigner: { ...eudiPidSigner(), kind: 'toString' } }));
  });

  describe('accessTokenKeyRef', () => {
    const reject = (keyRef, keyRepository) => expect(check(issuerConfig({ accessTokenKeyRef: keyRef }), keyRepository)).rejects.toThrow();

    it('publishes the key under its kid, and no private member', async () => {
      const config = issuerConfig();
      const issuer = await buildIssuer(config, { repositories: createMemoryRepositories() });
      const { kid, x, y } = testKeys.get(config.accessTokenKeyRef);
      expect(issuer.jwks.keys).toEqual([{
        kty: 'EC', crv: 'P-256', x, y, kid, alg: 'ES256', use: 'sig',
      }]);
    });

    it('serves the stored jwks as given, without reading a key', async () => {
      const storedJwks = {
        keys: [{
          kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'stored', alg: 'ES256', use: 'sig',
        }],
      };
      const repositories = createMemoryRepositories();
      const config = { ...(await check(issuerConfig())), jwks: storedJwks };
      expect(createIssuer(config, { repositories }).jwks).toEqual(storedJwks);
      expect(repositories.state.keyFetches).toEqual([]);
    });

    it('rejects a missing key', () => reject('no-such-key'));

    it('rejects a missing Key Reference', () => expect(check(issuerConfig({ accessTokenKeyRef: undefined }))).rejects.toThrow());

    it('publishes a key without a stored kid under its thumbprint', async () => {
      const keyRef = newKeyRef({ kid: undefined });
      const issuer = await buildIssuer(issuerConfig({ accessTokenKeyRef: keyRef }), { repositories: createMemoryRepositories() });
      expect(issuer.jwks.keys).toEqual([expect.objectContaining({ kid: await thumbprintOf(keyRef) })]);
    });

    it.each(INVALID_KIDS)('rejects a key whose stored kid is %j', (kid) => reject('bad-kid', repositoryWith('bad-kid', { ...newKeyPair().privateJwk, kid })));

    it('rejects a key of a type outside the algorithm table', () => reject('x25519', repositoryWith('x25519', { ...unsupportedKey.export({ format: 'jwk' }), kid: 'k' })));

    it('rejects a public JWK', () => {
      const { publicJwk } = newKeyPair();
      return reject('public', repositoryWith('public', publicJwk));
    });

    it('reads the key once', async () => {
      const config = issuerConfig();
      const repositories = createMemoryRepositories();
      await check(config, repositories.keys);
      expect(repositories.state.keyFetches.filter((ref) => ref === config.accessTokenKeyRef)).toHaveLength(1);
    });
  });

  describe('trustAnchors.issuer', () => {
    const { issuer: _issuer, ...noIssuer } = issuerConfig().trustAnchors;

    it('is rejected when given but empty', () => rejects(issuerConfig({ trustAnchors: { ...noIssuer, issuer: [] } })));

    it('is required by an x5c metadata signer', () => expect(check(issuerConfig({ trustAnchors: noIssuer }))).rejects.toThrow());

    it('is not needed without a metadata signer', () => expect(check(issuerConfig({ metadataSigner: undefined, trustAnchors: noIssuer }))).resolves.toBeDefined());

    it('is not needed by a jwk metadata signer', async () => {
      await expect(check(issuerConfig({ metadataSigner: jwkSigner(), trustAnchors: { ...noIssuer, issuer: [read('pid-issuer-ca-02.pem')] } }))).resolves.toBeDefined();
    });
  });

  describe('credential_signing_alg_values_supported', () => {
    const withAlgs = (algs) => {
      const { credentialConfigurations } = issuerConfig();
      return issuerConfig({
        credentialConfigurations: {
          [PID_CONFIGURATION_ID]: { ...credentialConfigurations[PID_CONFIGURATION_ID], credential_signing_alg_values_supported: algs },
        },
      });
    };
    const published = async (config) => {
      const issuer = await buildIssuer(config, { repositories: createMemoryRepositories() });
      return [issuer.issuerMetadata, decodeJwt(issuer.signedIssuerMetadata)]
        .map((m) => m.credential_configurations_supported[PID_CONFIGURATION_ID].credential_signing_alg_values_supported);
    };

    it('is copied into the metadata of that configuration', async () => {
      expect(await published(withAlgs(['ES256']))).toEqual([['ES256'], ['ES256']]);
    });

    it('accepts every supported algorithm', async () => {
      expect(await published(withAlgs(SUPPORTED_SIGNING_ALGS))).toEqual(Array(2).fill(SUPPORTED_SIGNING_ALGS));
    });

    it('is omitted when absent', async () => {
      expect(await published(withAlgs(undefined))).toEqual([undefined, undefined]);
    });

    it.each([[[]], [['RS256']], [['ES256', 'none']], ['ES256']])('rejects %j', (algs) => expect(check(withAlgs(algs))).rejects.toThrow());
  });

  describe('walletSigningAlgs', () => {
    const advertised = async (input) => {
      const { authorizationServerMetadata: as, issuerMetadata } = await check(input);
      return [
        as.dpop_signing_alg_values_supported,
        as.client_attestation_signing_alg_values_supported,
        as.client_attestation_pop_signing_alg_values_supported,
        issuerMetadata.credential_configurations_supported[PID_CONFIGURATION_ID].proof_types_supported.jwt.proof_signing_alg_values_supported,
      ];
    };

    it('advertises every supported algorithm when unset', async () => {
      expect(await advertised(issuerConfig())).toEqual(Array(4).fill(SUPPORTED_SIGNING_ALGS));
    });

    it('advertises the given list', async () => {
      expect(await advertised(issuerConfig({ walletSigningAlgs: ['ES256', 'ES384'] }))).toEqual(Array(4).fill(['ES256', 'ES384']));
    });

    it.each([[[]], [['RS256']], [['ES256', 'none']], ['ES256']])('rejects %j', (algs) => rejects(issuerConfig({ walletSigningAlgs: algs })));
  });

  it('treats Wallet Attestation providers as optional, but not when required', async () => {
    const { walletAttestationProviders: _providers, ...anchors } = issuerConfig().trustAnchors;
    await expect(check(issuerConfig({ walletAttestationRequired: undefined, trustAnchors: anchors }))).resolves.toBeDefined();
    await expect(check(issuerConfig({ walletAttestationRequired: false, trustAnchors: anchors }))).resolves.toBeDefined();
    await rejects(issuerConfig({ walletAttestationRequired: true, trustAnchors: anchors }));
  });

  it.each(['issuer', 'walletAttestationProviders', 'keyAttestationProviders'])(
    'rejects empty or unparsable %s trust anchors',
    async (key) => {
      const base = issuerConfig().trustAnchors;
      await rejects(issuerConfig({ trustAnchors: { ...base, [key]: [] } }));
      await rejects(issuerConfig({ trustAnchors: { ...base, [key]: ['garbage'] } }));
    },
  );

  const withKeyAttestation = (required, c = issuerConfig().credentialConfigurations[PID_CONFIGURATION_ID]) => (
    { ...c, keyAttestationRequired: required }
  );
  const { keyAttestationProviders: _providers, ...withoutProviders } = issuerConfig().trustAnchors;

  it('accepts a config without Key Attestation Trust Anchors', async () => {
    await check(issuerConfig({
      trustAnchors: withoutProviders,
      credentialConfigurations: { [PID_CONFIGURATION_ID]: withKeyAttestation(false) },
    }));
  });

  it('rejects keyAttestationRequired without Key Attestation Trust Anchors', async () => {
    await rejects(issuerConfig({ trustAnchors: withoutProviders }));
  });

  it('rejects batchSize when a credential configuration does not require Key Attestation', async () => {
    const c = issuerConfig().credentialConfigurations[PID_CONFIGURATION_ID];
    await rejects(issuerConfig({
      batchSize: 3,
      credentialConfigurations: { [PID_CONFIGURATION_ID]: c, 'urn:a:1': withKeyAttestation(false, c), 'urn:b:1': c },
    }));
  });

  it.each(['issuer', 'walletAttestationProviders', 'keyAttestationProviders'])(
    'rejects a non-CA certificate in the %s trust anchors',
    async (key) => {
      const { leafPem } = await generatedChain();
      const base = issuerConfig().trustAnchors;
      await rejects(issuerConfig({ trustAnchors: { ...base, [key]: [...base[key], leafPem] } }));
    },
  );

  describe.each(['issuer', 'walletAttestationProviders', 'keyAttestationProviders'])('%s trust anchor key type', (key) => {
    const withAnchor = async (keyType) => {
      const base = issuerConfig().trustAnchors;
      return issuerConfig({ trustAnchors: { ...base, [key]: [...base[key], await generatedCaWithKey(keyType)] } });
    };

    it.each(['secp256k1', 'Ed25519', 'Ed448', 'brainpoolP256r1'])('rejects a %s CA', async (keyType) => rejects(await withAnchor(keyType)));

    it.each(['P-256', 'P-384', 'rsa', 'rsa-pss'])('accepts a %s CA', async (keyType) => {
      await expect(check(await withAnchor(keyType))).resolves.toBeDefined();
    });
  });

  it.each([
    'accessTokenTtlSeconds', 'nonceTtlSeconds', 'walletAttestationMaxLifetimeSeconds', 'keyAttestationMaxAgeSeconds',
  ])('accepts a positive integer %s and rejects anything else', async (key) => {
    await expect(check(issuerConfig({ [key]: 60 }))).resolves.toMatchObject({ [key]: 60 });
    await Promise.all([0, -1, 1.5, '60', null].map((value) => rejects(issuerConfig({ [key]: value }))));
  });

  it.each([
    ['empty', {}],
    ['vct', {
      a: {
        format: FORMAT, vct: '', display: [{ name: 'n' }], validitySeconds: 1,
      },
    }],
    ['claims', {
      a: {
        format: FORMAT, vct: 'v', display: [{ name: 'n' }], validitySeconds: 1, claims: [['x']],
      },
    }],
    ['claim path', {
      a: {
        format: FORMAT, vct: 'v', display: [{ name: 'n' }], validitySeconds: 1, claims: [{ path: [] }],
      },
    }],
    ['empty claims', {
      a: {
        format: FORMAT, vct: 'v', display: [{ name: 'n' }], validitySeconds: 1, claims: [],
      },
    }],
    ['empty claim display', {
      a: {
        format: FORMAT, vct: 'v', display: [{ name: 'n' }], validitySeconds: 1, claims: [{ path: ['x'], display: [] }],
      },
    }],
    ['no display name', {
      a: {
        format: FORMAT, vct: 'v', display: [{ locale: 'en' }], validitySeconds: 1,
      },
    }],
    ['empty display', {
      a: {
        format: FORMAT, vct: 'v', display: [], validitySeconds: 1,
      },
    }],
    ['validity', {
      a: {
        format: FORMAT, vct: 'v', display: [{ name: 'n' }], validitySeconds: 0,
      },
    }],
  ])('rejects malformed credential configurations (%s)', (_name, credentialConfigurations) => rejects(issuerConfig({ credentialConfigurations })));

  it.each([
    ['missing', undefined],
    ['unsupported', 'mso_mdoc'],
  ])('rejects a credential configuration whose format is %s', (_name, format) => rejects(issuerConfig({
    credentialConfigurations: { a: { format, vct: 'v', validitySeconds: 1 } },
  })));

  it('accepts a credential configuration without display or claims, and an issuer without display', async () => {
    const { display: _display, ...noDisplay } = issuerConfig();
    await buildIssuer({
      ...noDisplay,
      credentialConfigurations: { a: { format: FORMAT, vct: 'v', validitySeconds: 1 } },
    }, { repositories: createMemoryRepositories() });
  });

  describe('claim metadata path', () => {
    const withPath = (path) => issuerConfig({
      credentialConfigurations: {
        a: {
          format: FORMAT, vct: 'v', validitySeconds: 1, claims: [{ path }],
        },
      },
    });
    it.each([[['nationalities', null]], [['nationalities', 0]]])('publishes %j', async (path) => {
      const { issuerMetadata } = await check(withPath(path));
      expect(issuerMetadata.credential_configurations_supported.a.credential_metadata.claims[0].path).toEqual(path);
    });
    it.each([[['nationalities', -1]], [['nationalities', 0.5]], [['nationalities', {}]], [['']]])('refuses %j', (path) => rejects(withPath(path)));
  });

  it('rejects an empty issuer display, and a logo without uri', async () => {
    await rejects(issuerConfig({ display: [] }));
    await rejects(issuerConfig({ display: [{ name: 'x', logo: { alt_text: 'a' } }] }));
  });
});
