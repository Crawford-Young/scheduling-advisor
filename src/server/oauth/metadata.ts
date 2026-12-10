import {
  buildOAuthProtectedResourceMetadata,
  type OAuthMetadata,
  type OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/server'
import { ISSUER, MCP_RESOURCE, OAUTH_SCOPES } from './config'

// The discovery documents (design §2.1, docs/agents/mcp-oauth.md): RFC 8414
// authorization server metadata and RFC 9728 protected resource metadata.
// Built once at module scope, so a bad issuer fails at boot. Served by our
// own routes under src/app/.well-known, not the SDK's `oauthMetadataResponse`,
// because the resource document has two paths and our own headers.

export const AUTHORIZATION_ENDPOINT = `${ISSUER}/oauth/authorize`
export const TOKEN_ENDPOINT = `${ISSUER}/api/oauth/token`
export const REGISTRATION_ENDPOINT = `${ISSUER}/api/oauth/register`
export const REVOCATION_ENDPOINT = `${ISSUER}/api/oauth/revoke`

const METADATA_MAX_AGE_SECONDS = 3600

export const AUTHORIZATION_SERVER_METADATA = Object.freeze({
  issuer: ISSUER,
  authorization_endpoint: AUTHORIZATION_ENDPOINT,
  token_endpoint: TOKEN_ENDPOINT,
  registration_endpoint: REGISTRATION_ENDPOINT,
  revocation_endpoint: REVOCATION_ENDPOINT,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  scopes_supported: [...OAUTH_SCOPES],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
} satisfies OAuthMetadata)

export const PROTECTED_RESOURCE_METADATA: Readonly<OAuthProtectedResourceMetadata> = Object.freeze({
  ...buildOAuthProtectedResourceMetadata({
    oauthMetadata: AUTHORIZATION_SERVER_METADATA,
    resourceServerUrl: new URL(MCP_RESOURCE),
    scopesSupported: [...OAUTH_SCOPES],
    resourceName: 'Cybond',
  }),
  bearer_methods_supported: ['header'],
})

/** A discovery document: public, cacheable for an hour, readable from any origin. */
export function metadataResponse(document: object): Response {
  return Response.json(document, {
    headers: {
      'Cache-Control': `public, max-age=${METADATA_MAX_AGE_SECONDS}`,
      'Access-Control-Allow-Origin': '*',
    },
  })
}
