export default {
  bail: true,
  moduleNameMapper: {
    "^@docknetwork/crypto-utils$": "<rootDir>/../crypto-utils/src/index.js",
    "^@docknetwork/crypto-utils/(.*)$": "<rootDir>/../crypto-utils/src/$1",
  },
  clearMocks: true,
  testTimeout: 30000,
  testEnvironment: "./tests/test-environment",
  transform: {
    "^.+\\.(ts|js|mjs)$": ["babel-jest", { rootMode: "upward" }],
  },
  transformIgnorePatterns: [
    "/node_modules/(?!@polkadot|@babel|multiformats|@docknetwork|@stablelib|@openid4vc|@owf|@sd-jwt|dcql|pkijs|asn1js|@peculiar/utils|@peculiar/asn1-schema|@peculiar/asn1-x509|bytestreamjs|@noble|jose)",
  ],
  workerIdleMemoryLimit: "1G",
  verbose: true,
  globals: {
    Uint8Array,
    Uint32Array,
    ArrayBuffer,
    TextDecoder,
    TextEncoder,
    Buffer,
  },
};
