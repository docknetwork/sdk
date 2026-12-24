import { Oauth2ErrorCodes } from '@openid4vc/oauth2';
import { REQUEST_ENCRYPTION_KEY_REF, issuerConfig } from '../support/helpers.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';
import {
  build, config as baseConfig, receivePids, rejection,
} from './credential-request.js';

const configFor = (req, res) => issuerConfig({
  accessTokenKeyRef: baseConfig.accessTokenKeyRef,
  credentialRequestEncryption: req === undefined ? undefined : { keyRef: REQUEST_ENCRYPTION_KEY_REF, required: req },
  credentialResponseEncryption: res === undefined ? undefined : { required: res },
});

const SETUPS = [
  [undefined, undefined], [false, undefined], [true, undefined], [false, false], [true, false], [true, true],
];

describe('credential endpoint encryption', () => {
  describe.each(SETUPS)('request %s / response %s', (req, res) => {
    const config = configFor(req, res);
    const requestsEncryptable = req !== undefined;
    const plainRequestAllowed = req !== true;
    const plainResponseAllowed = res !== true;
    const responsesEncryptable = res !== undefined;

    const outcome = async (o, accepted) => {
      if (!accepted) return rejection({ config, ...o }, Oauth2ErrorCodes.InvalidEncryptionParameters);
      const { call, responseKey } = await build({ config, ...o });
      const response = await call();
      expect(typeof response === 'string').toBe(!o.noResponseEncryption);
      return expect(await receivePids(response, responseKey)).toHaveLength(1);
    };

    it('plain request, plain response', () => outcome({ jwe: false, noResponseEncryption: true }, plainRequestAllowed && plainResponseAllowed));
    it('encrypted request, plain response', () => outcome({ noResponseEncryption: true }, requestsEncryptable && plainResponseAllowed));
    it('encrypted request, encrypted response', () => outcome({}, requestsEncryptable && responsesEncryptable));
    it('plain request, encrypted response', () => outcome({ jwe: false }, false));
  });

  describe('metadata', () => {
    const metadataFor = async (req, res) => (await buildIssuer(configFor(req, res), { repositories: createMemoryRepositories() })).issuerMetadata;

    it.each(SETUPS)('advertises exactly what is configured for request %s / response %s', async (req, res) => {
      const metadata = await metadataFor(req, res);
      expect(metadata.credential_request_encryption?.encryption_required).toBe(req);
      expect(metadata.credential_response_encryption?.encryption_required).toBe(res);
      const ENCS = ['A128GCM', 'A256GCM'];
      expect(metadata.credential_request_encryption?.enc_values_supported).toEqual(req === undefined ? undefined : ENCS);
      expect(metadata.credential_response_encryption).toEqual(res === undefined ? undefined : {
        alg_values_supported: ['ECDH-ES'], enc_values_supported: ENCS, encryption_required: res,
      });
    });
  });
});
