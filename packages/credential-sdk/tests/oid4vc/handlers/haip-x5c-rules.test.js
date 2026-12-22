import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { toDer } from '@owf/x509';
import { createIssuerConfig } from '../../../src/oid4vc/index.js';
import { PID_ISSUER_CA_PEM, WALLET_PROVIDER_CA_PEM } from '../support/fixtures.js';
import {
  PID_CONFIGURATION_ID, configNow, eudiPidSigner, issuerConfig, newKey, now, walletProvider,
} from '../support/helpers.js';
import { walletAttestation } from '../support/wallet-items.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';
import * as tokenRequest from './token-request.js';
import * as credentialRequest from './credential-request.js';

const signerWithAnchor = eudiPidSigner({
  certificateChainPem: [...eudiPidSigner().certificateChainPem, PID_ISSUER_CA_PEM],
});
const x5cWithAnchor = [...walletProvider.x5c, Buffer.from(toDer(WALLET_PROVIDER_CA_PEM)).toString('base64')];

describe('enforceHaipX5cRules, for a certificate list that contains its Trust Anchor', () => {
  describe('metadata signer, when the settings are saved', () => {
    const save = (enforceHaipX5cRules) => createIssuerConfig(
      issuerConfig({ metadataSigner: signerWithAnchor, enforceHaipX5cRules }),
      { keyRepository: createMemoryRepositories().keys, now: configNow },
    );

    it('saves the settings when the rule is off', async () => {
      await expect(save(false)).resolves.toBeDefined();
    });

    it('refuses to save when the rule is on', async () => {
      await expect(save(true)).rejects.toThrow();
    });
  });

  describe('credential signer, when an offer is created', () => {
    const createOffer = async (enforceHaipX5cRules) => {
      const issuer = await buildIssuer(issuerConfig({ enforceHaipX5cRules }), { repositories: createMemoryRepositories() });
      return issuer.createCredentialOffer({
        credentialConfigurationId: PID_CONFIGURATION_ID,
        claims: { family_name: 'Lovelace' },
        credentialSigner: signerWithAnchor,
        now: configNow,
      });
    };

    it('creates the offer when the rule is off', async () => {
      await expect(createOffer(false)).resolves.toBeDefined();
    });

    it('refuses the offer when the rule is on', async () => {
      await expect(createOffer(true)).rejects.toThrow();
    });
  });

  describe('Wallet Attestation, at the token endpoint', () => {
    const requestWith = async (enforceHaipX5cRules) => {
      const walletKey = await newKey();
      const wia = await walletAttestation({
        provider: walletProvider, cnfJwk: walletKey.jwk, now, header: { x5c: x5cWithAnchor },
      });
      return { config: { ...tokenRequest.config, enforceHaipX5cRules }, walletKey, wia };
    };

    it('issues a token when the rule is off', async () => {
      const { call } = await tokenRequest.build(await requestWith(false));
      await expect(call()).resolves.toBeDefined();
    });

    it('answers invalid_client when the rule is on', async () => {
      await tokenRequest.rejection(await requestWith(true), Oauth2ErrorCodes.InvalidClient);
    });
  });

  describe('Key Attestation, at the credential endpoint', () => {
    const requestWith = (enforceHaipX5cRules) => ({
      config: { ...credentialRequest.config, enforceHaipX5cRules },
      attestationHeader: { x5c: x5cWithAnchor },
    });

    it('issues a credential when the rule is off', async () => {
      const { call } = await credentialRequest.build(requestWith(false));
      await expect(call()).resolves.toBeDefined();
    });

    it('answers invalid_proof when the rule is on', async () => {
      await credentialRequest.rejection(requestWith(true), Oauth2ErrorCodes.InvalidProof);
    });
  });
});
