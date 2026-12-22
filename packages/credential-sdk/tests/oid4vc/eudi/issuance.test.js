import { PID_ISSUER_CA_PEM } from '../support/fixtures.js';
import { now, walletProvider } from '../support/helpers.js';
import { createMockIssuer } from './issuer.js';
import { createEudiWallet } from './wallet.js';

const claims = { given_name: 'Ada', family_name: 'Lovelace', birth_date: '1815-12-10' };

const BY_REFERENCE = 'by reference';
const cases = ['by value', BY_REFERENCE].flatMap((delivery) => [false, true].flatMap((txCode) => [undefined, 5].map((batchSize) => ({
  delivery, txCode, batchSize, title: `${delivery}, ${txCode ? 'with' : 'without'} tx_code, ${batchSize ? `batch of ${batchSize}` : 'no batch'}`,
}))));

describe('EUDI wallet issuance, end to end', () => {
  it.each(cases)('stores a PID per attested key: offer $title', async ({ delivery, txCode, batchSize }) => {
    const issuer = await createMockIssuer({ batchSize });
    const offer = await issuer.createOffer({
      claims, selectivelyDisclosable: [['birth_date']], txCode, byReference: delivery === BY_REFERENCE,
    });
    expect(offer.link).toContain(delivery === BY_REFERENCE ? 'credential_offer_uri=' : 'credential_offer=');
    const wallet = createEudiWallet({
      fetch: issuer.fetch, provider: walletProvider, issuerTrustAnchors: [PID_ISSUER_CA_PEM], now,
    });

    const pids = await wallet.issue(offer.link, { txCode: offer.txCode });

    expect(pids).toHaveLength(batchSize ?? 1);
    pids.forEach((pid) => expect(pid).toMatchObject(claims));
  });

  it('stores a PID with a selectively disclosable nested field, every claim revealed', async () => {
    const issuer = await createMockIssuer();
    const nested = { ...claims, birth_place: { country: 'UK', locality: 'London' } };
    const offer = await issuer.createOffer({ claims: nested, selectivelyDisclosable: [['birth_place', 'country']] });
    const wallet = createEudiWallet({
      fetch: issuer.fetch, provider: walletProvider, issuerTrustAnchors: [PID_ISSUER_CA_PEM], now,
    });

    const [pid] = await wallet.issue(offer.link);

    expect(pid).toMatchObject(nested);
  });
});
