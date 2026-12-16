import { createIssuer, createIssuerConfig } from '../../../src/oid4vc/index.js';
import { configNow, testKeys } from './helpers.js';

/**
 * The issuer's repositories over Maps, with the rules every caller's repositories must follow: a Pre-Authorized Code is
 * redeemed once, a c_nonce and a session are spent once, and a jti is accepted once per kind. Tests
 * seed `data.offers`, `data.credentialData`, `data.sessions` and `data.nonces`, and assert on what
 * `state` recorded. `keys` starts as a copy of `testKeys` at creation, so build the config (which adds keys) first;
 * `state.keyFetches` lists the Key References fetched.
 */
export function createMemoryRepositories() {
  const data = {
    offers: new Map(),
    credentialData: new Map(),
    sessions: new Map(),
    nonces: new Map(),
    keys: new Map(testKeys),
  };
  const jtis = new Set();
  const state = {
    redeemed: [], sessions: [], spentNonces: [], spentSessions: [], jtis: [], keyFetches: [],
  };
  return {
    state,
    data,
    offers: {
      get: async (code) => data.offers.get(code),
      redeem: async (code) => {
        const offer = data.offers.get(code);
        if (!data.offers.delete(code)) return undefined;
        state.redeemed.push(code);
        return { id: offer.id, credentialData: data.credentialData.get(offer.id) };
      },
    },
    sessions: {
      create: async (offerId, credentialData) => {
        state.sessions.push(offerId);
        data.sessions.set(offerId, credentialData);
      },
      get: async (offerId) => data.sessions.get(offerId),
      spend: async (offerId) => {
        state.spentSessions.push(offerId);
        return data.sessions.delete(offerId);
      },
    },
    nonces: {
      issue: async ({ cNonce, expiresAt }) => { data.nonces.set(cNonce, { expiresAt }); },
      get: async (cNonce) => data.nonces.get(cNonce),
      spend: async (cNonce) => {
        state.spentNonces.push(cNonce);
        return data.nonces.delete(cNonce);
      },
    },
    keys: {
      get: async (keyRef) => {
        state.keyFetches.push(keyRef);
        return data.keys.get(keyRef);
      },
    },
    jtis: {
      register: async (entry) => {
        const key = `${entry.kind}:${entry.jti}`;
        if (jtis.has(key)) return false;
        jtis.add(key);
        state.jtis.push(entry);
        return true;
      },
    },
  };
}

/** `repositories` with some methods of one concern replaced, e.g. `override(repos, 'sessions', { get })`. */
export const override = (repositories, concern, methods) => ({
  ...repositories,
  [concern]: { ...repositories[concern], ...methods },
});

/**
 * `createIssuer` over `createIssuerConfig`, with the config passed through JSON as a database would. The config
 * is created at the fixture time, over a Key Repository of its own so the `repositories` count only the handlers' fetches.
 */
export const buildIssuer = async (input, { repositories, keyRepository = createMemoryRepositories().keys }) => {
  const issuerConfig = await createIssuerConfig(input, { keyRepository, now: configNow });
  return createIssuer(JSON.parse(JSON.stringify(issuerConfig)), { repositories });
};
