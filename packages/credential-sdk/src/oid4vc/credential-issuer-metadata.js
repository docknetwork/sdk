import { Openid4vciVersion } from '@openid4vc/openid4vci';
import { publishedJwk } from './key.js';
import {
  ENCRYPTION_ALG, ENCRYPTION_ENCS, ENCRYPTION_USAGE, SUPPORTED_SIGNING_ALGS,
} from './constants.js';

/** @import { IssuerConfig } from './issuer-config.js' */
/** @import { KeyPair } from './key.js' */
/** @import { Openid4vciIssuer } from '@openid4vc/openid4vci' */

/**
 * Credential Issuer Metadata (OpenID4VCI 1.0 §12.2) for a config. Display and Claim metadata are spec-shaped in the config
 * and published as given. A credential configuration advertises `key_attestations_required` only when it requires one.
 * @param {IssuerConfig} config
 * @param {Openid4vciIssuer} openid4vciIssuer The library object that creates the document.
 * @param {{ requestEncryptionKey: (KeyPair|undefined) }} keys The loaded request-encryption key, only when configured.
 */
export function buildCredentialIssuerMetadata(config, openid4vciIssuer, { requestEncryptionKey }) {
  const {
    issuerUrl, display, credentialConfigurations, batchSize, credentialRequestEncryption, credentialResponseEncryption,
  } = config;
  return openid4vciIssuer.createCredentialIssuerMetadata({
    credential_issuer: issuerUrl,
    credential_endpoint: `${issuerUrl}/credential`,
    nonce_endpoint: `${issuerUrl}/nonce`,
    display,
    ...(credentialRequestEncryption && {
      credential_request_encryption: {
        jwks: { keys: [publishedJwk(requestEncryptionKey, ENCRYPTION_USAGE)] },
        enc_values_supported: ENCRYPTION_ENCS,
        encryption_required: credentialRequestEncryption.required,
      },
    }),
    ...(batchSize && { batch_credential_issuance: { batch_size: batchSize } }),
    ...(credentialResponseEncryption && {
      credential_response_encryption: {
        alg_values_supported: [ENCRYPTION_ALG],
        enc_values_supported: ENCRYPTION_ENCS,
        encryption_required: credentialResponseEncryption.required,
      },
    }),
    credential_configurations_supported: Object.fromEntries(
      Object.entries(credentialConfigurations).map(([id, c]) => [id, {
        format: c.format,
        scope: id,
        vct: c.vct,
        ...(c.credential_signing_alg_values_supported && { credential_signing_alg_values_supported: c.credential_signing_alg_values_supported }),
        cryptographic_binding_methods_supported: ['jwk'],
        proof_types_supported: {
          jwt: { proof_signing_alg_values_supported: SUPPORTED_SIGNING_ALGS, ...(c.keyAttestationRequired && { key_attestations_required: {} }) },
        },
        ...((c.display || c.claims) && {
          credential_metadata: { display: c.display, claims: c.claims },
        }),
      }]),
    ),
  });
}

/**
 * The library's `IssuerMetadataResult` for our metadata; the OpenID4VC library's issuer calls take it.
 * Internal: the issuer object builds it once.
 */
export const toLibraryIssuerMetadataResult = (
  credentialIssuer,
  authorizationServerMetadata,
  knownCredentialConfigurations,
) => ({
  originalDraftVersion: Openid4vciVersion.V1,
  credentialIssuer,
  authorizationServers: [authorizationServerMetadata],
  knownCredentialConfigurations,
});
