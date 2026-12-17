import { preAuthorizedCodeGrantIdentifier } from '@openid4vc/oauth2';

/** @import { IssuerConfig } from './issuer-config.js' */
/** @import { Oauth2AuthorizationServer } from '@openid4vc/oauth2' */

/**
 * Authorization Server Metadata (RFC 8414) for a config; the issuer is its own authorization server.
 * @param {IssuerConfig} config
 * @param {Oauth2AuthorizationServer} authorizationServer The library object that creates the document.
 */
export function buildAuthorizationServerMetadata({
  issuerUrl, trustAnchors, walletSigningAlgs, walletAttestationRequired,
}, authorizationServer) {
  return authorizationServer.createAuthorizationServerMetadata({
    issuer: issuerUrl,
    token_endpoint: `${issuerUrl}/token`,
    jwks_uri: `${issuerUrl}/jwks`,
    grant_types_supported: [preAuthorizedCodeGrantIdentifier],
    'pre-authorized_grant_anonymous_access_supported': !walletAttestationRequired,
    ...(trustAnchors.walletAttestationProviders && {
      token_endpoint_auth_methods_supported: ['attest_jwt_client_auth'],
      client_attestation_signing_alg_values_supported: walletSigningAlgs,
      client_attestation_pop_signing_alg_values_supported: walletSigningAlgs,
    }),
    dpop_signing_alg_values_supported: walletSigningAlgs,
  });
}
