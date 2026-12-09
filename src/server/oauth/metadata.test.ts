// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { SITE_URL } from '@/lib/site-routes'
import {
  AUTHORIZATION_SERVER_METADATA,
  PROTECTED_RESOURCE_METADATA,
  metadataResponse,
} from './metadata'

// Design §2.1: the two discovery documents. Every URL is on SITE_URL (the
// hardcoded canonical origin), never on an env-derived host.

describe('PROTECTED_RESOURCE_METADATA (RFC 9728)', () => {
  it('names the MCP resource, this issuer, the three scopes and header bearer only', () => {
    expect(PROTECTED_RESOURCE_METADATA).toEqual({
      resource: `${SITE_URL}/api/mcp`,
      authorization_servers: [SITE_URL],
      scopes_supported: ['cybond.read', 'cybond.write', 'cybond.checkins'],
      bearer_methods_supported: ['header'],
      resource_name: 'Cybond',
    })
  })

  it('serialises without undefined members', () => {
    expect(Object.keys(JSON.parse(JSON.stringify(PROTECTED_RESOURCE_METADATA)))).toEqual([
      'resource',
      'authorization_servers',
      'scopes_supported',
      'resource_name',
      'bearer_methods_supported',
    ])
  })
})

describe('AUTHORIZATION_SERVER_METADATA (RFC 8414)', () => {
  it('is the full document of §2.1', () => {
    expect(AUTHORIZATION_SERVER_METADATA).toEqual({
      issuer: SITE_URL,
      authorization_endpoint: `${SITE_URL}/oauth/authorize`,
      token_endpoint: `${SITE_URL}/api/oauth/token`,
      registration_endpoint: `${SITE_URL}/api/oauth/register`,
      revocation_endpoint: `${SITE_URL}/api/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['cybond.read', 'cybond.write', 'cybond.checkins'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    })
  })

  it('offers S256 only, never plain', () => {
    expect(AUTHORIZATION_SERVER_METADATA.code_challenge_methods_supported).not.toContain('plain')
  })

  it('is frozen: no caller can change what is served', () => {
    expect(Object.isFrozen(AUTHORIZATION_SERVER_METADATA)).toBe(true)
    expect(Object.isFrozen(PROTECTED_RESOURCE_METADATA)).toBe(true)
  })
})

describe('metadataResponse', () => {
  it('serves JSON, cacheable for an hour, readable cross-origin', async () => {
    const res = metadataResponse(AUTHORIZATION_SERVER_METADATA)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^application\/json/)
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(await res.json()).toEqual(AUTHORIZATION_SERVER_METADATA)
  })
})
