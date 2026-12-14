import { hash } from '../../../src/oid4vc/hash.js';

const ABC_DIGESTS = [
  ['sha-256', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  [
    'sha-384',
    'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed'
      + '8086072ba1e7cc2358baeca134c825a7',
  ],
  [
    'sha-512',
    'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a'
      + '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
  ],
];

describe('hash', () => {
  test.each(ABC_DIGESTS)('%s of "abc" is the published digest', (alg, hex) => {
    const bytes = new TextEncoder().encode('abc');
    expect(hash('abc', alg).toString('hex')).toBe(hex);
    expect(hash(bytes, alg).toString('hex')).toBe(hex);
    expect(hash(bytes.buffer, alg).toString('hex')).toBe(hex);
  });

  test.each(['md5', 'sha256', 'sha3-256', '__proto__', 'constructor'])(
    'rejects %s',
    (alg) => {
      expect(() => hash('abc', alg)).toThrow();
    },
  );
});
