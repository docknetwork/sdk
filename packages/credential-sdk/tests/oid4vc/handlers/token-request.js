/** Builds token requests for `handleTokenRequest` tests: every default is valid, an override breaks one piece. */
import { compactVerify, decodeJwt, importJWK } from 'jose';
import { Oauth2ServerErrorResponseError } from '../../../src/oid4vc/index.js';
import {
  issuerConfig, newKey, now, nowSec, walletProvider,
} from '../support/helpers.js';
import {
  CLIENT_ID, attestationPop, dpop, walletAttestation,
} from '../support/wallet-items.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';

export const config = issuerConfig({ metadataSigner: undefined });
export const ISSUER = config.issuerUrl;
export const TOKEN_URL = `${ISSUER}/token`;
const PREAUTH = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';

/** Repositories holding one redeemable offer, `code-1` for `offer-1`. */
export const createRepositories = ({ offer, registerJti } = {}) => {
  const repositories = createMemoryRepositories();
  repositories.data.offers.set('code-1', { id: 'offer-1', expiresAt: new Date(now.getTime() + 60000), ...offer });
  return registerJti ? { ...repositories, jtis: { register: registerJti } } : repositories;
};

const buildWia = async (o, walletKey) => o.wia ?? walletAttestation({
  provider: walletProvider,
  cnfJwk: walletKey.jwk,
  now,
  claims: { ...(o.noIat && { iat: undefined }), ...(o.wiaLifetime && { exp: nowSec + o.wiaLifetime }) },
});

const buildPop = async (o, walletKey) => o.pop ?? attestationPop({
  key: o.popKey ?? walletKey,
  audience: o.popAud ?? ISSUER,
  now,
  claims: { jti: o.popJti ?? 'pop-jti-1' },
  header: o.popAlg && { alg: o.popAlg },
});

const buildDpop = async (o, walletKey) => o.dpop ?? dpop({
  key: o.dpopKey ?? walletKey,
  htu: o.htu ?? TOKEN_URL,
  now,
  claims: { jti: o.dpopJti ?? 'dpop-jti-1' },
  header: o.dpopAlg && { alg: o.dpopAlg },
});

const bodyOf = (o) => ('rawBody' in o
  ? o.rawBody
  : {
    client_id: CLIENT_ID, grant_type: PREAUTH, 'pre-authorized_code': 'code-1', ...o.body,
  });

/** Builds a token request; every default is valid, `o` overrides one piece. */
export async function build(o = {}) {
  const walletKey = o.walletKey ?? await newKey();
  const headers = new Headers();
  if (!o.noWia) headers.set('OAuth-Client-Attestation', await buildWia(o, walletKey));
  if (!o.noPop) headers.set('OAuth-Client-Attestation-PoP', await buildPop(o, walletKey));
  if (!o.noDpop) headers.set('DPoP', await buildDpop(o, walletKey));
  const repositories = o.repositories ?? createRepositories(o);
  return {
    walletKey,
    repositories,
    call: async () => (await buildIssuer(o.config ?? config, { repositories })).handleTokenRequest({
      request: { headers, body: bodyOf(o) },
      now,
    }),
  };
}

/** Builds a request with `o`, expects the OAuth `error`, and that the code was not spent. */
export const rejection = async (o, error) => {
  const { call, repositories } = await build(o);
  const err = await call().then(() => null, (e) => e);
  expect(err).toBeInstanceOf(Oauth2ServerErrorResponseError);
  expect(err.errorResponse.error).toBe(error);
  expect(repositories.state?.redeemed ?? []).toEqual([]);
  return err;
};

/** Verifies an access token against the issuer's published jwks. */
export const verifyAccessToken = async (jwt) => {
  const { jwks } = await buildIssuer(config, { repositories: createMemoryRepositories() });
  const { protectedHeader } = await compactVerify(jwt, await importJWK(jwks.keys[0], 'ES256'));
  return { payload: decodeJwt(jwt), protectedHeader };
};
