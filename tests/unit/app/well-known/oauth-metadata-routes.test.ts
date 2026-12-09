import { describe, expect, it } from 'vitest'
import { AUTHORIZATION_SERVER_METADATA, PROTECTED_RESOURCE_METADATA } from '@/server/oauth/metadata'

// The discovery routes serve the documents built in src/server/oauth/metadata.ts
// (design §2.1): GET only, public, cacheable, readable from any origin. OPTIONS
// answers 405 so Next never auto-answers it with 204.
const HTTP_OK = 200
const HTTP_METHOD_NOT_ALLOWED = 405

const routes = [
  [
    '/.well-known/oauth-protected-resource',
    await import('@/app/.well-known/oauth-protected-resource/route'),
    PROTECTED_RESOURCE_METADATA,
  ],
  [
    '/.well-known/oauth-protected-resource/api/mcp',
    await import('@/app/.well-known/oauth-protected-resource/api/mcp/route'),
    PROTECTED_RESOURCE_METADATA,
  ],
  [
    '/.well-known/oauth-authorization-server',
    await import('@/app/.well-known/oauth-authorization-server/route'),
    AUTHORIZATION_SERVER_METADATA,
  ],
] as const

describe.each(routes)('%s route', (_path, route, document) => {
  it('serves its document on GET with the discovery headers', async () => {
    const response = route.GET()
    expect(response.status).toBe(HTTP_OK)
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600')
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(await response.json()).toEqual(document)
  })

  it('answers OPTIONS with 405 and Allow: GET', () => {
    const response = route.OPTIONS()
    expect(response.status).toBe(HTTP_METHOD_NOT_ALLOWED)
    expect(response.headers.get('Allow')).toBe('GET')
  })

  it('exports GET and OPTIONS only', () => {
    expect(Object.keys(route).sort()).toEqual(['GET', 'OPTIONS'])
  })
})
