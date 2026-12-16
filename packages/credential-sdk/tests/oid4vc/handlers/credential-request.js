/** Builds credential requests for `handleCredentialRequest` tests: every default is valid, an override breaks one piece. */
import { SupportedAuthenticationScheme } from '@openid4vc/oauth2';
import {
  SignJWT, calculateJwkThumbprint, compactDecrypt, importJWK,
} from 'jose';
import { Oauth2ServerErrorResponseError } from '../../../src/oid4vc/index.js';
import {
  PID_CONFIGURATION_ID, issuerConfig, newKey, now, nowSec, requestEncryptionPublicJwk, testKeys, eudiPidSigner, walletProvider,
} from '../support/helpers.js';
import {
  CLIENT_ID, dpop, encryptRequest, jwtProof, keyAttestation,
} from '../support/wallet-items.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';

export const config = issuerConfig({
  metadataSigner: undefined,
  credentialConfigurations: {
    ...issuerConfig().credentialConfigurations,
    'urn:other:1': { ...issuerConfig().credentialConfigurations[PID_CONFIGURATION_ID], vct: 'urn:other:1' },
  },
});
export const ISSUER = config.issuerUrl;
export const claims = { given_name: 'Ada', family_name: 'Lovelace', birth_date: '1815-12-10' };
const CREDENTIAL_URL = `${ISSUER}/credential`;

/** Repositories holding the session `offer-1` and the c_nonce `c-nonce-1`. */
export const createRepositories = ({ registerJti, session = { claims, selectivelyDisclosable: [['birth_date']] } } = {}) => {
  const repositories = createMemoryRepositories();
  repositories.data.sessions.set('offer-1', { credentialConfigurationId: PID_CONFIGURATION_ID, credentialSigner: eudiPidSigner(), ...session });
  repositories.data.nonces.set('c-nonce-1', { expiresAt: new Date(now.getTime() + 60000) });
  return registerJti ? { ...repositories, jtis: { register: registerJti } } : repositories;
};

const nowSecOf = (o) => Math.floor((o.tokenNow ?? now).getTime() / 1000);

const signAccessToken = async (o, dpopKey) => {
  const signerJwk = o.accessSigner ?? testKeys.get(config.accessTokenKeyRef);
  return new SignJWT({
    ...(!o.noClientId && { client_id: CLIENT_ID }),
    cnf: { jkt: await calculateJwkThumbprint((o.cnfKey ?? dpopKey).jwk) },
  }).setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: signerJwk.kid })
    .setIssuer(o.tokenIss ?? ISSUER)
    .setAudience(o.tokenAud ?? ISSUER)
    .setSubject('offer-1')
    .setJti('token-jti-1')
    .setIssuedAt(nowSecOf(o))
    .setExpirationTime(nowSecOf(o) + 300)
    .sign(await importJWK(signerJwk, 'ES256'));
};

const buildProofs = async (o, attested, cNonce) => {
  const attestation = o.attestation ?? await keyAttestation({
    provider: o.attestationKey ? { key: o.attestationKey } : walletProvider,
    attestedJwks: o.attestedKeys ?? [attested.jwk],
    nonce: o.attestationNonce ?? cNonce,
    now,
    claims: { iat: nowSec - (o.attestationAge ?? 10) },
    header: o.attestationHeader,
  });
  return o.proofs ?? [await jwtProof({
    key: o.proofKey ?? attested,
    audience: ISSUER,
    nonce: cNonce,
    now,
    keyAttestation: o.noAttestation ? undefined : attestation,
    claims: o.proofClaims,
    header: { ...(o.proofAlg && { alg: o.proofAlg }), ...o.proofHeader },
  })];
};

const buildBody = async (o, proofs) => {
  const responseKey = await newKey('ECDH-ES');
  const body = {
    credential_configuration_id: PID_CONFIGURATION_ID,
    proofs: { jwt: proofs },
    credential_response_encryption: { jwk: { ...responseKey.jwk, alg: 'ECDH-ES' }, enc: 'A128GCM' },
    ...o.body,
  };
  if (o.noResponseEncryption) delete body.credential_response_encryption;
  return { body, responseKey };
};

const buildHeaders = async (o, dpopKey, accessToken) => {
  const dpopJwt = await dpop({
    key: dpopKey, htu: o.htu ?? CREDENTIAL_URL, now, accessToken, claims: { jti: o.dpopJti ?? 'dpop-jti-1', ...(o.ath && { ath: o.ath }) }, header: o.dpopAlg && { alg: o.dpopAlg },
  });
  const headers = new Headers();
  if (!o.noAuth) headers.set('Authorization', `${o.scheme ?? SupportedAuthenticationScheme.DPoP} ${accessToken}`);
  headers.set('DPoP', dpopJwt);
  return headers;
};

const wireBodyOf = async (o, body) => {
  if ('rawBody' in o) return o.rawBody;
  return o.jwe ?? true
    ? encryptRequest({ body, issuerJwk: requestEncryptionPublicJwk, header: o.jweHeader })
    : body;
};

/** Builds a credential request; every default is valid, `o` overrides one piece. */
export async function build(o = {}) {
  const attested = o.attested ?? await newKey();
  const dpopKey = o.dpopKey ?? await newKey();
  const accessToken = o.accessToken ?? await signAccessToken(o, dpopKey);
  const proofs = await buildProofs(o, attested, o.cNonce ?? 'c-nonce-1');
  const { body, responseKey } = await buildBody(o, proofs);
  const headers = await buildHeaders(o, dpopKey, accessToken);
  const wireBody = await wireBodyOf(o, body);
  const repositories = o.repositories ?? createRepositories(o);
  return {
    attested,
    responseKey,
    repositories,
    body,
    call: async () => (await buildIssuer(o.config ?? config, { repositories })).handleCredentialRequest({
      request: { headers, body: wireBody }, now,
    }),
  };
}

/** Builds a request with `o`, expects the OAuth `error` (and `status`), and that nothing was spent. */
export const rejection = async (o, error, status) => {
  const { call, repositories } = await build(o);
  const err = await call().then(() => null, (e) => e);
  expect(err).toBeInstanceOf(Oauth2ServerErrorResponseError);
  expect(err.errorResponse.error).toBe(error);
  if (status) expect(err.status).toBe(status);
  if (status === 401) expect(err.headers).toEqual({ 'WWW-Authenticate': `${SupportedAuthenticationScheme.DPoP} error="${error}"` });
  expect(repositories.state?.spentNonces ?? []).toEqual([]);
  expect(repositories.state?.spentSessions ?? []).toEqual([]);
  return err;
};

/** Returns every minted SD-JWT VC, in order; decrypts the response first when it is a JWE. */
export const receivePids = async (response, responseKey) => {
  if (typeof response !== 'string') return response.credentials.map((c) => c.credential);
  const { plaintext } = await compactDecrypt(response, responseKey.privateKey);
  return JSON.parse(new TextDecoder().decode(plaintext)).credentials.map((c) => c.credential);
};
export const receivePid = async (jwe, responseKey) => (await receivePids(jwe, responseKey))[0];
export const jwtPart = (sdJwt, i) => JSON.parse(Buffer.from(sdJwt.split('.')[i], 'base64url'));
