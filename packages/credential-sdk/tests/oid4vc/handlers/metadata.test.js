import { toDer } from '@owf/x509';
import { importX509, jwtVerify } from 'jose';
import { EUDI_PID_SIGNER_PEM } from '../support/fixtures.js';
import {
  PID_CONFIGURATION_ID, REQUEST_ENCRYPTION_KEY_REF, issuerConfig, testKeys,
} from '../support/helpers.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';

describe('issuer metadata', () => {
  const config = issuerConfig();
  const { issuerUrl } = config;
  const issuerPromise = buildIssuer(config, { repositories: createMemoryRepositories() });

  it('leaves key_attestations_required out of a configuration that does not require it', async () => {
    const [id, c] = Object.entries(config.credentialConfigurations)[0];
    const { issuerMetadata } = await buildIssuer(
      { ...config, credentialConfigurations: { [id]: { ...c, keyAttestationRequired: false } } },
      { repositories: createMemoryRepositories() },
    );
    expect(issuerMetadata.credential_configurations_supported[id].proof_types_supported.jwt.key_attestations_required).toBeUndefined();
  });

  it('reflects the config and requires Key Attestations where configured', async () => {
    const { issuerMetadata: metadata } = await issuerPromise;
    expect(metadata).toMatchObject({
      credential_issuer: issuerUrl,
      credential_endpoint: `${issuerUrl}/credential`,
      nonce_endpoint: `${issuerUrl}/nonce`,
      display: [{
        name: 'Test Issuer', locale: 'en', logo: { uri: config.display[0].logo.uri, alt_text: 'Test logo' },
      }],
    });
    expect(metadata.credential_request_encryption.jwks.keys)
      .toEqual([expect.objectContaining({ kid: testKeys.get(REQUEST_ENCRYPTION_KEY_REF).kid, alg: 'ECDH-ES', use: 'enc' })]);
    expect(metadata.credential_request_encryption.jwks.keys[0].d).toBeUndefined();
    const pid = metadata.credential_configurations_supported[PID_CONFIGURATION_ID];
    expect(pid).toMatchObject({ vct: PID_CONFIGURATION_ID, scope: PID_CONFIGURATION_ID });
    expect(pid.proof_types_supported.jwt.key_attestations_required).toEqual({});
    expect(pid.credential_signing_alg_values_supported).toEqual(['ES256']);
    expect(pid.credential_metadata.claims).toEqual([
      { path: ['family_name'], mandatory: true, display: [{ name: 'Family name', locale: 'en' }] },
      { path: ['birth_place', 'country'], display: [{ name: 'Birth country', locale: 'en' }] },
    ]);
  });

  it('advertises attestation-based client authentication only with Wallet Attestation providers', async () => {
    const { authorizationServerMetadata: advertised } = await issuerPromise;
    expect(advertised).toMatchObject({
      token_endpoint_auth_methods_supported: ['attest_jwt_client_auth'],
      client_attestation_signing_alg_values_supported: ['ES256', 'ES384', 'ES512', 'ES256K', 'PS256', 'PS384', 'PS512', 'Ed25519', 'Ed448'],
      client_attestation_pop_signing_alg_values_supported: ['ES256', 'ES384', 'ES512', 'ES256K', 'PS256', 'PS384', 'PS512', 'Ed25519', 'Ed448'],
    });
    const bare = await buildIssuer(issuerConfig({ walletAttestation: undefined }), { repositories: createMemoryRepositories() });
    expect(bare.authorizationServerMetadata).not.toHaveProperty('token_endpoint_auth_methods_supported');
    expect(bare.authorizationServerMetadata).not.toHaveProperty('client_attestation_signing_alg_values_supported');
    expect(bare.authorizationServerMetadata).not.toHaveProperty('client_attestation_pop_signing_alg_values_supported');
  });

  it('gives a credential no logo unless its own display does, and publishes every spec display field', async () => {
    const full = {
      name: 'Full',
      locale: 'de',
      description: 'd',
      background_color: '#000',
      text_color: '#fff',
      logo: { uri: 'https://x/l.png', alt_text: 'alt' },
      background_image: { uri: 'https://x/b.png' },
    };
    const { issuerMetadata } = await buildIssuer(issuerConfig({
      credentialConfigurations: {
        a: {
          format: 'dc+sd-jwt', vct: 'a', validitySeconds: 1, display: [{ name: 'Plain' }, full],
        },
        b: { format: 'dc+sd-jwt', vct: 'b', validitySeconds: 1 },
      },
    }), { repositories: createMemoryRepositories() });
    const { a, b } = issuerMetadata.credential_configurations_supported;
    expect(a.credential_metadata).toEqual({
      display: [{ name: 'Plain' }, full],
    });
    expect(b.credential_metadata).toBeUndefined();
  });

  it('omits the logo when the config has none', async () => {
    const { issuerMetadata } = await buildIssuer(issuerConfig({ display: [{ name: 'No Logo' }] }), { repositories: createMemoryRepositories() });
    expect(issuerMetadata.display).toEqual([{ name: 'No Logo' }]);
  });

  it('builds authorization server metadata from the issuer URL', async () => {
    expect((await issuerPromise).authorizationServerMetadata).toMatchObject({
      issuer: issuerUrl, token_endpoint: `${issuerUrl}/token`, jwks_uri: `${issuerUrl}/jwks`,
    });
  });

  it('advertises anonymous Pre-Authorized Code access only when Wallet Attestation is not required', async () => {
    expect((await issuerPromise).authorizationServerMetadata['pre-authorized_grant_anonymous_access_supported']).toBe(false);
    const { trustAnchors } = issuerConfig().walletAttestation;
    const optional = await buildIssuer(issuerConfig({ walletAttestation: { trustAnchors } }), { repositories: createMemoryRepositories() });
    expect(optional.authorizationServerMetadata['pre-authorized_grant_anonymous_access_supported']).toBe(true);
  });

  it('publishes the access-token public key at jwks', async () => {
    const { kid } = testKeys.get(config.accessTokenKeyRef);
    const { keys } = (await issuerPromise).jwks;
    expect(keys).toEqual([expect.objectContaining({ kty: 'EC', crv: 'P-256', kid })]);
    expect(keys[0].d).toBeUndefined();
  });

  it('signs the metadata once, with the metadata signer chain', async () => {
    const jwt = (await issuerPromise).signedIssuerMetadata;
    const { payload, protectedHeader } = await jwtVerify(jwt, await importX509(EUDI_PID_SIGNER_PEM, 'ES256'));
    expect(protectedHeader).toMatchObject({ alg: 'ES256', typ: 'openidvci-issuer-metadata+jwt', x5c: [Buffer.from(toDer(EUDI_PID_SIGNER_PEM)).toString('base64')] });
    expect(payload).toMatchObject({ sub: issuerUrl, credential_issuer: issuerUrl });
  });

  it('fails with a plain error when the metadata key is gone from the repository', async () => {
    const repositories = createMemoryRepositories();
    repositories.data.keys.delete(config.metadataSigner.keyRef);
    await expect(buildIssuer(config, { repositories, keyRepository: repositories.keys })).rejects.toThrow();
  });

  it('has no signed metadata when signing is off, and still serves the unsigned documents', async () => {
    const unsigned = issuerConfig({ metadataSigner: undefined });
    const issuer = await buildIssuer(unsigned, { repositories: createMemoryRepositories() });
    expect(issuer.signedIssuerMetadata).toBeUndefined();
    expect(issuer.issuerMetadata.credential_issuer).toBe(unsigned.issuerUrl);
  });
});
