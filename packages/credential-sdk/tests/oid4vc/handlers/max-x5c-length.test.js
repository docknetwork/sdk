import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { createIssuerConfig } from '../../../src/oid4vc/index.js';
import {
  PID_CONFIGURATION_ID, configNow, issuerConfig, newKey, now, signerWithAnchor, walletProvider, x5cWithAnchor,
} from '../support/helpers.js';
import { walletAttestation } from '../support/wallet-items.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';
import * as tokenRequest from './token-request.js';
import * as credentialRequest from './credential-request.js';

describe('maxX5cLength', () => {
  describe('metadata signer, when the settings are saved', () => {
    const save = (maxX5cLength) => createIssuerConfig(
      issuerConfig({ metadataSigner: signerWithAnchor, maxX5cLength }),
      { keyRepository: createMemoryRepositories().keys, now: configNow },
    );

    it('saves a list the limit allows', async () => {
      await expect(save(signerWithAnchor.certificateChainPem.length)).resolves.toBeDefined();
    });

    it('refuses a list longer than the limit', async () => {
      await expect(save(signerWithAnchor.certificateChainPem.length - 1)).rejects.toThrow();
    });
  });

  describe('credential signer, when an offer is created', () => {
    const createOffer = async (maxX5cLength) => {
      const issuer = await buildIssuer(issuerConfig({ maxX5cLength }), { repositories: createMemoryRepositories() });
      return issuer.createCredentialOffer({
        credentialConfigurationId: PID_CONFIGURATION_ID,
        claims: { family_name: 'Lovelace' },
        credentialSigner: signerWithAnchor,
        now: configNow,
      });
    };

    it('creates the offer for a list the limit allows', async () => {
      await expect(createOffer(signerWithAnchor.certificateChainPem.length)).resolves.toBeDefined();
    });

    it('refuses the offer for a list longer than the limit', async () => {
      await expect(createOffer(signerWithAnchor.certificateChainPem.length - 1)).rejects.toThrow();
    });
  });

  describe('Wallet Attestation, at the token endpoint', () => {
    const requestWith = async (maxX5cLength) => {
      const walletKey = await newKey();
      const wia = await walletAttestation({
        provider: walletProvider, cnfJwk: walletKey.jwk, now, header: { x5c: x5cWithAnchor },
      });
      return { config: { ...tokenRequest.config, maxX5cLength }, walletKey, wia };
    };

    it('issues a token for a list the limit allows', async () => {
      const { call } = await tokenRequest.build(await requestWith(x5cWithAnchor.length));
      await expect(call()).resolves.toBeDefined();
    });

    it('answers invalid_client for a list longer than the limit', async () => {
      await tokenRequest.rejection(await requestWith(x5cWithAnchor.length - 1), Oauth2ErrorCodes.InvalidClient);
    });
  });

  describe('Key Attestation, at the credential endpoint', () => {
    const requestWith = (maxX5cLength) => ({
      config: { ...credentialRequest.config, maxX5cLength },
      attestationHeader: { x5c: x5cWithAnchor },
    });

    it('issues a credential for a list the limit allows', async () => {
      const { call } = await credentialRequest.build(requestWith(x5cWithAnchor.length));
      await expect(call()).resolves.toBeDefined();
    });

    it('answers invalid_proof for a list longer than the limit', async () => {
      await credentialRequest.rejection(requestWith(x5cWithAnchor.length - 1), Oauth2ErrorCodes.InvalidProof);
    });
  });
});
