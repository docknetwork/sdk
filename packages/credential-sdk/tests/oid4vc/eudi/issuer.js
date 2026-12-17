/**
 * A mock issuer for end-to-end tests: `createIssuer` over in-memory repositories like a caller's stores, and a
 * `fetch` that routes the wallet's requests to it in-process, with the clock pinned to `now`.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { Oauth2ServerErrorResponseError } from '../../../src/oid4vc/index.js';
import {
  PID_CONFIGURATION_ID, issuerConfig, now, eudiPidSigner,
} from '../support/helpers.js';
import { buildIssuer, createMemoryRepositories } from '../support/memory-repositories.js';

const JWT_TYPE = 'application/jwt';
const OFFER_TTL_MS = 300 * 1000;
const TX_CODE_LENGTH = 6;

/** @param {{ batchSize?: number }} [options] */
export async function createMockIssuer({ batchSize } = {}) {
  const config = issuerConfig({ batchSize });
  const repositories = createMemoryRepositories();
  const servedOffers = new Map();
  const issuer = await buildIssuer(config, { repositories });

  const { origin, pathname } = new URL(config.issuerUrl);
  const routes = {
    [`GET ${origin}/.well-known/openid-credential-issuer${pathname}`]: async (req) => (
      req.headers.get('accept')?.includes(JWT_TYPE)
        ? new Response(issuer.signedIssuerMetadata, { headers: { 'Content-Type': JWT_TYPE } })
        : Response.json(issuer.issuerMetadata)),
    [`GET ${origin}/.well-known/oauth-authorization-server${pathname}`]: async () => Response.json(issuer.authorizationServerMetadata),
    [`POST ${issuer.authorizationServerMetadata.token_endpoint}`]: async (req) => Response.json(await issuer.handleTokenRequest({
      request: { headers: req.headers, body: Object.fromEntries(new URLSearchParams(await req.text())) }, now,
    })),
    [`POST ${issuer.issuerMetadata.nonce_endpoint}`]: async () => Response.json(await issuer.handleNonceRequest({ now })),
    [`POST ${issuer.issuerMetadata.credential_endpoint}`]: async (req) => new Response(
      await issuer.handleCredentialRequest({ request: { headers: req.headers, body: await req.text() }, now }),
      { headers: { 'Content-Type': JWT_TYPE } },
    ),
  };

  return {
    /** Routes a request to the issuer; an OAuth rejection becomes its status, headers and JSON body. */
    async fetch(url, init) {
      const req = new Request(url, init);
      if (req.method === 'GET' && servedOffers.has(req.url)) return Response.json(servedOffers.get(req.url));
      const route = routes[`${req.method} ${req.url}`];
      if (!route) return new Response(null, { status: 404 });
      try {
        return await route(req);
      } catch (e) {
        if (!(e instanceof Oauth2ServerErrorResponseError)) throw e;
        return Response.json(e.errorResponse, { status: e.status, headers: e.headers });
      }
    },

    /**
     * An offer for `claims`, as a link by value or by reference (`credential_offer_uri`), and its
     * Transaction Code when `txCode` is set.
     */
    async createOffer({
      credentialConfigurationId = PID_CONFIGURATION_ID, claims, selectivelyDisclosable = [], credentialSigner = eudiPidSigner(), txCode: withTxCode = false, byReference = false,
    }) {
      const id = randomBytes(16).toString('base64url');
      const preAuthorizedCode = randomBytes(32).toString('base64url');
      const txCode = withTxCode ? String(randomInt(10 ** TX_CODE_LENGTH)).padStart(TX_CODE_LENGTH, '0') : undefined;
      const credentialOfferUri = `${config.issuerUrl}/offers/${id}`;
      const { credentialOffer, credentialOfferObject } = await issuer.createCredentialOffer({
        credentialConfigurationId,
        preAuthorizedCode,
        claims,
        selectivelyDisclosable,
        credentialSigner,
        now,
        ...(txCode && { txCode: { input_mode: 'numeric', length: TX_CODE_LENGTH } }),
        ...(byReference && { credentialOfferUri }),
      });
      if (byReference) servedOffers.set(credentialOfferUri, credentialOfferObject);
      repositories.data.offers.set(preAuthorizedCode, { id, expiresAt: new Date(now.getTime() + OFFER_TTL_MS), txCode });
      repositories.data.credentialData.set(id, {
        credentialConfigurationId, claims, selectivelyDisclosable, credentialSigner,
      });
      return { link: credentialOffer, txCode };
    },
  };
}
