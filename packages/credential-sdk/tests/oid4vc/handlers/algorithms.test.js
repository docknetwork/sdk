import {
  constants, createPrivateKey, createPublicKey, verify,
} from 'node:crypto';
import { decodeProtectedHeader } from 'jose';
import { createIssuer, createIssuerConfig } from '../../../src/oid4vc/index.js';
import {
  PID_CONFIGURATION_ID, configNow, issuerConfig, newKey, now, nowSec, pemKeyRef,
} from '../support/helpers.js';
import { generatedChain } from '../support/generated-chain.js';
import {
  attestationPop, dpop, keyAttestation, walletAttestation,
} from '../support/wallet-items.js';
import { createMemoryRepositories } from '../support/memory-repositories.js';
import { TOKEN_URL, build as buildTokenRequest } from './token-request.js';
import {
  ISSUER, build, claims, createRepositories, receivePid,
} from './credential-request.js';

const CASES = [['ES256', 'P-256', 'sha256'], ['ES384', 'P-384', 'sha384'], ['ES512', 'P-521', 'sha512'], ['ES256K', 'secp256k1', 'sha256'], ['PS256', 'rsa', 'sha256'], ['PS384', 'rsa', 'sha384'], ['PS512', 'rsa', 'sha512'], ['Ed25519', 'Ed25519', null], ['Ed448', 'Ed448', null]];
const ALL_ALGS = CASES.map(([alg]) => alg);

describe.each(CASES)('%s end to end', (alg, curve, hash) => {
  /** Verifies a compact JWS the way RFC 7518 says, independently of the SDK. */
  const verifiesWith = (jws, publicKey) => {
    const [header, payload, signature] = jws.split('.');
    const options = curve === 'rsa'
      ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: Number(hash.slice(3)) / 8 }
      : { dsaEncoding: 'ieee-p1363' };
    return verify(hash, Buffer.from(`${header}.${payload}`), { key: publicKey, ...options }, Buffer.from(signature, 'base64url'));
  };

  it('signs access tokens, credentials and metadata with the key, and accepts wallet items in the algorithm', async () => {
    const validAt = [configNow, now];
    const issuerChain = await generatedChain('digitalSignature', curve, validAt);
    // An RSA key signs PS256 unless its stored `alg` says otherwise.
    const storedAlg = curve === 'rsa' && alg !== 'PS256' ? alg : undefined;
    const keyRef = pemKeyRef(issuerChain.leafKeyPem, undefined, storedAlg);
    const providerChain = await generatedChain('digitalSignature', curve, validAt);
    const credentialSigner = { kind: 'x5c', certificateChainPem: [issuerChain.leafPem], keyRef };
    const config = issuerConfig({
      metadataSigner: { kind: 'jwk', keyRef },
      accessTokenKeyRef: keyRef,
      trustAnchors: { issuer: [issuerChain.caPem], walletAttestationProviders: [providerChain.caPem], keyAttestationProviders: [providerChain.caPem] },
      credentialConfigurations: {
        [PID_CONFIGURATION_ID]: { ...issuerConfig().credentialConfigurations[PID_CONFIGURATION_ID], credential_signing_alg_values_supported: ALL_ALGS },
      },
    });
    const provider = { x5c: providerChain.leafX5c, key: createPrivateKey(providerChain.leafKeyPem) };
    const header = { alg };

    // Published documents.
    const issuer = createIssuer(
      JSON.parse(JSON.stringify(await createIssuerConfig(config, { keyRepository: createMemoryRepositories().keys, now: configNow }))),
      { repositories: createMemoryRepositories() },
    );
    const [jwk] = issuer.jwks.keys;
    expect(jwk).toMatchObject({ alg, use: 'sig', ...(curve === 'rsa' ? { kty: 'RSA' } : { crv: curve }) });
    const metadataHeader = decodeProtectedHeader(issuer.signedIssuerMetadata);
    expect(metadataHeader.alg).toBe(alg);
    expect(verifiesWith(issuer.signedIssuerMetadata, createPublicKey({ key: metadataHeader.jwk, format: 'jwk' }))).toBe(true);
    const { authorizationServerMetadata: as, issuerMetadata } = issuer;
    [
      as.dpop_signing_alg_values_supported,
      as.client_attestation_signing_alg_values_supported,
      as.client_attestation_pop_signing_alg_values_supported,
      issuerMetadata.credential_configurations_supported[PID_CONFIGURATION_ID].proof_types_supported.jwt.proof_signing_alg_values_supported,
    ].forEach((algs) => expect(algs).toEqual(ALL_ALGS));

    await expect(issuer.createCredentialOffer({
      credentialConfigurationId: PID_CONFIGURATION_ID, preAuthorizedCode: 'code-1', claims, credentialSigner, now: configNow,
    })).resolves.toBeDefined();

    // Token: DPoP, Wallet Attestation and its PoP in the algorithm.
    const walletKey = await newKey(alg);
    const { call: requestToken } = await buildTokenRequest({
      config,
      walletKey,
      wia: await walletAttestation({
        provider, cnfJwk: walletKey.jwk, now, header,
      }),
      pop: await attestationPop({
        key: walletKey, audience: ISSUER, now, claims: { jti: 'pop-jti-1' }, header,
      }),
      dpop: await dpop({
        key: walletKey, htu: TOKEN_URL, now, claims: { jti: 'dpop-jti-1' }, header,
      }),
    });
    const { access_token: accessToken } = await requestToken();
    expect(decodeProtectedHeader(accessToken).alg).toBe(alg);
    expect(verifiesWith(accessToken, createPublicKey({ key: jwk, format: 'jwk' }))).toBe(true);

    // Credential: DPoP, credential proof and Key Attestation in the algorithm.
    const attested = await newKey(alg);
    const { call: requestCredential, responseKey } = await build({
      config,
      accessToken,
      dpopKey: walletKey,
      dpopAlg: alg,
      attested,
      proofAlg: alg,
      attestation: await keyAttestation({
        provider, attestedJwks: [attested.jwk], nonce: 'c-nonce-1', now, claims: { iat: nowSec - 10 }, header,
      }),
      repositories: createRepositories({ session: { claims, credentialSigner } }),
    });
    const pid = await receivePid(await requestCredential(), responseKey);
    const credential = pid.split('~')[0];
    expect(decodeProtectedHeader(credential).alg).toBe(alg);
    expect(verifiesWith(credential, createPublicKey(issuerChain.leafPem))).toBe(true);
  });
});

describe('a stored alg that cannot sign', () => {
  const storedKey = async (curve, alg) => {
    const chain = await generatedChain('digitalSignature', curve, [configNow]);
    const keyRef = pemKeyRef(chain.leafKeyPem, undefined, alg);
    return { chain, keyRef };
  };
  const save = (chain, keyRef) => createIssuerConfig(issuerConfig({
    metadataSigner: { kind: 'jwk', keyRef },
    trustAnchors: { issuer: [chain.caPem], walletAttestationProviders: [chain.caPem], keyAttestationProviders: [chain.caPem] },
  }), { keyRepository: createMemoryRepositories().keys, now: configNow });

  it.each([['rsa', 'RS256'], ['rsa', 'EdDSA'], ['P-256', 'ES384'], ['P-256', 'PS256'], ['rsa', 'ES256'], ['Ed25519', 'Ed448'], ['rsa', 'Ed25519'], ['Ed448', 'PS256']])('refuses a %s key stored with %s at save and at offer creation', async (curve, alg) => {
    const { chain, keyRef } = await storedKey(curve, alg);
    await expect(save(chain, keyRef)).rejects.toThrow();

    const good = await storedKey('P-256');
    const issuer = createIssuer(JSON.parse(JSON.stringify(await save(good.chain, good.keyRef))), { repositories: createMemoryRepositories() });
    const offer = (credentialSigner) => issuer.createCredentialOffer({
      credentialConfigurationId: PID_CONFIGURATION_ID, preAuthorizedCode: 'code-1', claims, credentialSigner, now: configNow,
    });
    await expect(offer({ kind: 'x5c', certificateChainPem: [good.chain.leafPem], keyRef: good.keyRef })).resolves.toBeDefined();
    await expect(offer({ kind: 'x5c', certificateChainPem: [chain.leafPem], keyRef })).rejects.toThrow();
  });
});
