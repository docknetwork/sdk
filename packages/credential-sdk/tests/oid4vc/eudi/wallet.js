/**
 * A mock of the EUDI Android reference wallet (2026.10.43, build 43) for Pre-Authorized Code issuance:
 * it sends what that wallet sends and checks the responses with the libraries,
 * more strictly than the real wallet does. Everything it reaches goes through the given `fetch`.
 */
import { X509Certificate, createHash, randomUUID } from 'node:crypto';
import { SdJwtVcInstance } from '@sd-jwt/sd-jwt-vc';
import {
  calculateJwkThumbprint, compactDecrypt, compactVerify, decodeProtectedHeader, importJWK, jwtVerify,
} from 'jose';
import * as pkijs from 'pkijs';
import { newKey } from '../support/helpers.js';
import {
  CLIENT_ID, attestationPop, dpop, encryptRequest, jwtProof, keyAttestation, walletAttestation,
} from '../support/wallet-items.js';

const PRE_AUTHORIZED_GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';
const METADATA_ALGS = ['ES256', 'ES384', 'ES512'];
const MAX_BATCH_KEYS = 10;
const JWT_TYPE = 'application/jwt';

const readCertificate = (cert) => new X509Certificate(cert.includes('-----BEGIN') ? cert : Buffer.from(cert, 'base64'));
const toPkijs = (cert) => pkijs.Certificate.fromBER(readCertificate(cert).raw);
const contentType = (res) => res.headers.get('content-type')?.split(';')[0].trim();

/** The leaf's public JWK, once PKIjs validated the `x5c` chain against the CA anchors at `now`. */
async function trustedLeafJwk(x5c, anchors, now) {
  if (!Array.isArray(x5c) || x5c.length === 0) throw new Error('missing x5c');
  const { result, resultMessage } = await new pkijs.CertificateChainValidationEngine({
    trustedCerts: anchors.map(toPkijs),
    certs: x5c.map(toPkijs).reverse(),
    checkDate: now,
  }).verify();
  if (!result) throw new Error(`x5c chain is not trusted: ${resultMessage}`);
  return readCertificate(x5c[0]).publicKey.export({ format: 'jwk' });
}

/** RFC 8414 §3: the well-known segment goes between the host and the identifier's path. */
const wellKnown = (identifier, name) => {
  const { origin, pathname } = new URL(identifier);
  return `${origin}/.well-known/${name}${pathname.replace(/\/$/, '')}`;
};

/**
 * @param {object} options
 * @param {typeof fetch} options.fetch
 * @param {{ key: any, x5c: string[] }} options.provider Signs the Wallet Attestation and Key Attestation.
 * @param {string[]} options.issuerTrustAnchors CA certificates (PEM) for the metadata and credential chains.
 * @param {Date} options.now Clock for every JWT the wallet signs and every check it makes.
 */
export function createEudiWallet({
  fetch, provider, issuerTrustAnchors, now,
}) {
  const getJson = async (url, init) => {
    const res = await fetch(url, init);
    if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${url}: ${res.status} ${await res.text()}`);
    return res.json();
  };

  async function resolveOffer(link) {
    const params = new URL(link).searchParams;
    const byValue = params.get('credential_offer');
    const uri = params.get('credential_offer_uri');
    if (!byValue === !uri) throw new Error('An offer carries exactly one of credential_offer and credential_offer_uri');
    if (uri && new URL(uri).protocol !== 'https:') throw new Error('credential_offer_uri must be https');
    const offer = byValue ? JSON.parse(byValue) : await getJson(uri);
    const issuer = new URL(offer.credential_issuer);
    if (issuer.protocol !== 'https:' || issuer.search || issuer.hash) throw new Error('credential_issuer must be https, without query or fragment');
    const grant = offer.grants?.[PRE_AUTHORIZED_GRANT];
    if (!grant?.['pre-authorized_code']) throw new Error('The offer has no Pre-Authorized Code');
    return { offer, grant };
  }

  /** Signed metadata only, checked as openid4vci-kt 0.14.1 does: typ, alg, trusted x5c, `sub`, `iat` present. */
  async function resolveIssuerMetadata(issuer) {
    const res = await fetch(wellKnown(issuer, 'openid-credential-issuer'), { headers: { Accept: JWT_TYPE } });
    if (!res.ok || contentType(res) !== JWT_TYPE) throw new Error('Issuer metadata is not signed');
    const jwt = await res.text();
    const { x5c, alg } = decodeProtectedHeader(jwt);
    if (!METADATA_ALGS.includes(alg)) throw new Error(`Unsupported metadata alg ${alg}`);
    const signerJwk = await trustedLeafJwk(x5c, issuerTrustAnchors, now);
    const { payload } = await jwtVerify(jwt, await importJWK(signerJwk, alg), {
      typ: 'openidvci-issuer-metadata+jwt',
      algorithms: METADATA_ALGS,
      subject: issuer,
      requiredClaims: ['iat', 'sub'],
      currentDate: now,
      clockTolerance: 60,
    });
    if (payload.credential_issuer !== issuer) throw new Error('Metadata credential_issuer differs from the offer');
    return payload;
  }

  /** Attestation-based client authentication must be advertised, even for the Pre-Authorized Code. */
  async function resolveAuthorizationServer(identifier) {
    const as = await getJson(wellKnown(identifier, 'oauth-authorization-server'));
    if (as.issuer !== identifier) throw new Error('AS metadata issuer differs from its identifier');
    if (!as.token_endpoint_auth_methods_supported?.includes('attest_jwt_client_auth')) throw new Error('No attest_jwt_client_auth');
    if (!as.client_attestation_signing_alg_values_supported?.includes('ES256')
      || !as.client_attestation_pop_signing_alg_values_supported?.includes('ES256')) throw new Error('Client attestation ES256 not supported');
    if (!as.dpop_signing_alg_values_supported?.includes('ES256')) throw new Error('DPoP ES256 not advertised');
    return as;
  }

  /** Checks one PID against its attested key; returns its disclosed claims. */
  async function verifyCredential(credential, key, { issuer, vct }) {
    if (typeof credential !== 'string') throw new Error('Credential must be a string');
    const { x5c, alg } = decodeProtectedHeader(credential.split('~')[0]);
    const signerKey = await importJWK(await trustedLeafJwk(x5c, issuerTrustAnchors, now), alg);
    const sdJwtVc = new SdJwtVcInstance({
      hasher: (data, hashAlg) => createHash(hashAlg.replace('-', '')).update(data).digest(),
      verifier: async (data, signature) => {
        await compactVerify(`${data}.${signature}`, signerKey);
        return true;
      },
    });
    const { payload } = await sdJwtVc.verify(credential, { currentDate: Math.floor(now.getTime() / 1000) });
    if (payload.iss !== issuer || payload.vct !== vct) throw new Error('Credential iss or vct is wrong');
    if (await calculateJwkThumbprint(payload.cnf.jwk) !== await calculateJwkThumbprint(key.jwk)) {
      throw new Error('Credential is not bound to its attested key');
    }
    return payload;
  }

  return {
    /**
     * Runs one issuance from an offer link; `txCode` is what the user types when the offer asks for one.
     * Resolves to the disclosed claims of every credential, in attested-key order.
     */
    async issue(offerLink, { txCode } = {}) {
      const { offer, grant } = await resolveOffer(offerLink);
      const issuer = offer.credential_issuer;
      const metadata = await resolveIssuerMetadata(issuer);
      const as = await resolveAuthorizationServer(metadata.authorization_servers?.[0] ?? issuer);
      if (Boolean(grant.tx_code) !== (txCode !== undefined)) throw new Error('A tx_code is entered exactly when the offer asks for one');

      const [configurationId] = offer.credential_configuration_ids;
      const configuration = metadata.credential_configurations_supported[configurationId];
      if (configuration?.format !== 'dc+sd-jwt') throw new Error(`Offered configuration ${configurationId} is not dc+sd-jwt`);
      if (!configuration.proof_types_supported?.jwt?.key_attestations_required) throw new Error('No jwt proof with key attestations');
      const requestKey = metadata.credential_request_encryption?.jwks?.keys?.find((k) => k.alg === 'ECDH-ES');
      if (!requestKey || !metadata.credential_response_encryption) throw new Error('Request and response encryption are required');

      const attestationKey = await newKey();
      const dpopKey = await newKey();
      const token = await getJson(as.token_endpoint, {
        method: 'POST',
        headers: {
          'OAuth-Client-Attestation': await walletAttestation({ provider, cnfJwk: attestationKey.jwk, now }),
          'OAuth-Client-Attestation-PoP': await attestationPop({ key: attestationKey, audience: as.issuer, now }),
          DPoP: await dpop({ key: dpopKey, htu: as.token_endpoint, now }),
        },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          grant_type: PRE_AUTHORIZED_GRANT,
          'pre-authorized_code': grant['pre-authorized_code'],
          ...(txCode !== undefined && { tx_code: txCode }),
        }),
      });
      if (token.token_type?.toLowerCase() !== 'dpop') throw new Error('Access token is not DPoP-bound');

      const { c_nonce: cNonce } = await getJson(metadata.nonce_endpoint, { method: 'POST' });
      const keyCount = Math.min(metadata.batch_credential_issuance?.batch_size ?? 1, MAX_BATCH_KEYS);
      const keys = await Promise.all(Array.from({ length: keyCount }, () => newKey()));
      const attestation = await keyAttestation({
        provider, attestedJwks: keys.map((k) => k.jwk), nonce: cNonce, now,
      });
      const responseKey = await newKey('ECDH-ES');
      const res = await fetch(metadata.credential_endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': JWT_TYPE,
          Authorization: `DPoP ${token.access_token}`,
          DPoP: await dpop({
            key: dpopKey, htu: metadata.credential_endpoint, now, accessToken: token.access_token,
          }),
        },
        body: await encryptRequest({
          issuerJwk: requestKey,
          body: {
            credential_configuration_id: configurationId,
            proofs: {
              jwt: [await jwtProof({
                key: keys[0], audience: issuer, nonce: cNonce, now, keyAttestation: attestation,
              })],
            },
            credential_response_encryption: {
              jwk: {
                ...responseKey.jwk, alg: 'ECDH-ES', use: 'enc', kid: randomUUID(),
              },
              enc: 'A128GCM',
            },
          },
        }),
      });
      if (!res.ok || contentType(res) !== JWT_TYPE) throw new Error(`Credential request failed: ${res.status} ${await res.text()}`);
      const { plaintext } = await compactDecrypt(await res.text(), responseKey.privateKey);
      const { credentials } = JSON.parse(new TextDecoder().decode(plaintext));
      if (!Array.isArray(credentials) || credentials.length !== keyCount) throw new Error(`Expected ${keyCount} credentials`);
      return Promise.all(keys.map((key, i) => verifyCredential(credentials[i].credential, key, { issuer, vct: configuration.vct })));
    },
  };
}
