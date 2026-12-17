import { generateKeyPairSync } from 'node:crypto';
import {
  INVALID_KIDS, PID_CONFIGURATION_ID, EUDI_PID_SIGNER_KEY_REF, configNow, issuerConfig, jwkSigner, newKeyRef, pemKeyRef, read, eudiPidSigner,
} from '../support/helpers.js';
import { generatedChain } from '../support/generated-chain.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';

describe('issuer.createCredentialOffer', () => {
  const config = issuerConfig();
  const claims = { given_name: 'Ada', birth_place: { country: 'UK' }, nationalities: ['GB'] };
  const offer = {
    credentialConfigurationId: PID_CONFIGURATION_ID, preAuthorizedCode: 'code-1', claims, credentialSigner: eudiPidSigner(), now: configNow,
  };

  it('offers every credential configuration with the Pre-Authorized Code', async () => {
    const issuer = await buildIssuer(config, { repositories: createMemoryRepositories() });
    const { credentialOfferObject } = await issuer.createCredentialOffer(offer);
    expect(credentialOfferObject).toMatchObject({
      credential_issuer: config.issuerUrl,
      credential_configuration_ids: [PID_CONFIGURATION_ID],
      grants: { 'urn:ietf:params:oauth:grant-type:pre-authorized_code': { 'pre-authorized_code': 'code-1' } },
    });
  });

  it('generates a fresh Pre-Authorized Code when none is given', async () => {
    const issuer = await buildIssuer(config, { repositories: createMemoryRepositories() });
    const { preAuthorizedCode: _code, ...withoutCode } = offer;
    const codeOf = async () => (await issuer.createCredentialOffer(withoutCode))
      .credentialOfferObject.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code']['pre-authorized_code'];
    const [first, second] = await Promise.all([codeOf(), codeOf()]);
    expect(first).toMatch(/^[\w-]{43}$/);
    expect(second).not.toBe(first);
  });

  it('adds the Transaction Code description and an offer URI when given', async () => {
    const issuer = await buildIssuer(config, { repositories: createMemoryRepositories() });
    const credentialOfferUri = `${config.issuerUrl}/offers/1`;
    const txCode = { input_mode: 'numeric', length: 6 };
    const { credentialOffer, credentialOfferObject } = await issuer.createCredentialOffer({
      ...offer, txCode, credentialOfferUri,
    });
    expect(credentialOffer).toContain(encodeURIComponent(credentialOfferUri));
    expect(credentialOfferObject.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code'].tx_code).toEqual(txCode);
  });

  it('offers only the named credential configuration, even when the issuer has several', async () => {
    const otherId = 'urn:other:1';
    const [pid] = Object.entries(config.credentialConfigurations);
    const issuer = await buildIssuer(
      { ...config, credentialConfigurations: { ...config.credentialConfigurations, [otherId]: { ...pid[1], vct: otherId } } },
      { repositories: createMemoryRepositories() },
    );
    const { credentialOfferObject } = await issuer.createCredentialOffer({ ...offer, credentialConfigurationId: otherId });
    expect(credentialOfferObject.credential_configuration_ids).toEqual([otherId]);
  });

  it('accepts Claim paths into objects and arrays, or none at all', async () => {
    const issuer = await buildIssuer(config, { repositories: createMemoryRepositories() });
    await issuer.createCredentialOffer({ ...offer, selectivelyDisclosable: [['given_name'], ['birth_place'], ['birth_place', 'country'], ['nationalities', 0]] });
    await issuer.createCredentialOffer({ ...offer, selectivelyDisclosable: [] });
  });

  it.each([
    ['an unknown configuration', { credentialConfigurationId: 'urn:nope' }],
    ['a reserved claim name', { claims: { ...claims, cnf: {} } }],
    ['an SD-JWT key nested in an object', { claims: { ...claims, address: { _sd: [] } } }],
    ['an SD-JWT key inside an array item', { claims: { ...claims, extra: [{ '...': 'x' }] } }],
    ['claims that are not an object', { claims: [] }],
    ['an empty Claim path', { selectivelyDisclosable: [[]] }],
    ['a null wildcard', { selectivelyDisclosable: [['nationalities', null]] }],
    ['a negative index', { selectivelyDisclosable: [['nationalities', -1]] }],
    ['a non-integer index', { selectivelyDisclosable: [['nationalities', 0.5]] }],
    ['a path that is not in the claims', { selectivelyDisclosable: [['nope']] }],
    ['an array index out of range', { selectivelyDisclosable: [['nationalities', 1]] }],
    ['a string step on an array', { selectivelyDisclosable: [['nationalities', 'x']] }],
    ['a step inside a string', { selectivelyDisclosable: [['given_name', 'x']] }],
    ['a path through __proto__', { claims: JSON.parse('{"__proto__":{"x":1}}'), selectivelyDisclosable: [['__proto__', 'x']] }],
    ['a path through constructor', { claims: { constructor: { x: 1 } }, selectivelyDisclosable: [['constructor', 'x']] }],
    ['a path through prototype', { claims: { a: { prototype: { x: 1 } } }, selectivelyDisclosable: [['a', 'prototype', 'x']] }],
  ])('refuses %s', async (_what, change) => {
    const issuer = await buildIssuer(config, { repositories: createMemoryRepositories() });
    await expect(async () => issuer.createCredentialOffer({ ...offer, ...change })).rejects.toThrow();
  });

  describe('credential signer', () => {
    const offerWith = async (credentialSigner, { issuerConfigOverrides, keys } = {}) => {
      const repositories = createMemoryRepositories();
      keys?.(repositories.data.keys);
      const issuer = await buildIssuer(issuerConfig(issuerConfigOverrides), { repositories });
      return issuer.createCredentialOffer({ ...offer, credentialSigner });
    };

    it('is required, and must be an x5c signer', async () => {
      await expect(offerWith(undefined)).rejects.toThrow();
      await expect(offerWith(jwkSigner())).rejects.toThrow();
    });

    it('is rejected when its key is not in the Key Repository', async () => {
      await expect(offerWith(eudiPidSigner(), { keys: (keys) => keys.delete(EUDI_PID_SIGNER_KEY_REF) })).rejects.toThrow();
    });

    it('is rejected when its key type is outside the algorithm table', async () => {
      const keyRef = pemKeyRef(generateKeyPairSync('x25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
      await expect(offerWith(eudiPidSigner({ keyRef }))).rejects.toThrow();
    });

    it('is rejected when its key does not match the leaf certificate', async () => {
      const mismatched = eudiPidSigner({ keyRef: newKeyRef() });
      await expect(offerWith(mismatched)).rejects.toThrow();
    });

    it.each(INVALID_KIDS)('is rejected when its key has the stored kid %j', async (kid) => {
      await expect(offerWith(eudiPidSigner(), {
        keys: (keys) => keys.set(EUDI_PID_SIGNER_KEY_REF, { ...keys.get(EUDI_PID_SIGNER_KEY_REF), kid }),
      })).rejects.toThrow();
    });

    it('is rejected when its chain does not validate against the issuer trust anchors', async () => {
      const { trustAnchors } = issuerConfig();
      const otherRoot = issuerConfig({ metadataSigner: undefined, trustAnchors: { ...trustAnchors, issuer: [read('test-other-root.pem')] } });
      const issuer = await buildIssuer(otherRoot, { repositories: createMemoryRepositories() });
      await expect(issuer.createCredentialOffer({ ...offer, credentialSigner: eudiPidSigner() })).rejects.toThrow();
    });

    it('is rejected when the issuer has no issuer trust anchors', async () => {
      const { issuer: _issuer, ...trustAnchors } = issuerConfig().trustAnchors;
      await expect(offerWith(eudiPidSigner(), { issuerConfigOverrides: { metadataSigner: undefined, trustAnchors } })).rejects.toThrow();
    });

    it('is rejected when its chain is expired at the offer time', async () => {
      const issuer = await buildIssuer(issuerConfig(), { repositories: createMemoryRepositories() });
      await expect(issuer.createCredentialOffer({ ...offer, now: new Date('2040-01-01T00:00:00Z') })).rejects.toThrow();
    });
  });

  describe('credential signer algorithm against the configuration', () => {
    const pid = issuerConfig().credentialConfigurations[PID_CONFIGURATION_ID];
    const offerSignedWithP384 = async (algs) => {
      const chain = await generatedChain('digitalSignature', 'P-384', [configNow]);
      const { credential_signing_alg_values_supported: _, ...withoutList } = pid;
      const { trustAnchors } = issuerConfig();
      const keyRef = pemKeyRef(chain.leafKeyPem);
      const issuer = await buildIssuer(issuerConfig({
        metadataSigner: undefined,
        trustAnchors: { ...trustAnchors, issuer: [chain.caPem] },
        credentialConfigurations: { [PID_CONFIGURATION_ID]: algs ? { ...pid, credential_signing_alg_values_supported: algs } : withoutList },
      }), { repositories: createMemoryRepositories() });
      return issuer.createCredentialOffer({
        ...offer, credentialSigner: { kind: 'x5c', certificateChainPem: [chain.leafPem], keyRef },
      });
    };

    it('is refused when the signer algorithm is outside the configuration list', async () => {
      await expect(offerSignedWithP384(['ES256'])).rejects.toThrow();
    });

    it('is accepted when the signer algorithm is in the configuration list', async () => {
      await expect(offerSignedWithP384(['ES256', 'ES384'])).resolves.toBeDefined();
    });

    it('accepts any supported signer when the configuration has no list', async () => {
      await expect(offerSignedWithP384(undefined)).resolves.toBeDefined();
    });
  });
});
