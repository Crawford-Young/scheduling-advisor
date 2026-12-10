import { beforeEach, describe, expect, it, vi } from 'vitest'

// The two seams the browser half of the AS calls through (cybond-specs#37):
// the CIMD-aware client lookup and the dedicated authorize limiter.

const { mockResolveClient, mockCheck, authorizeLimiter, authorizePageLimiter } = vi.hoisted(() => ({
  mockResolveClient: vi.fn(),
  mockCheck: vi.fn(),
  authorizeLimiter: { limit: vi.fn() },
  authorizePageLimiter: { limit: vi.fn() },
}))

vi.mock('./clients', () => ({ resolveClient: mockResolveClient }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheck }))
vi.mock('@/lib/redis', () => ({
  oauthAuthorizeRatelimit: authorizeLimiter,
  oauthAuthorizePageRatelimit: authorizePageLimiter,
}))

import { limitAuthorize, limitAuthorizePage, resolveAuthorizeClient } from './authorize-seams'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('resolveAuthorizeClient', () => {
  it('answers the CIMD-aware lookup, passing the caller IP for its fetch limit', async () => {
    const client = { id: 'https://client.example/meta.json' }
    mockResolveClient.mockResolvedValue(client)
    expect(await resolveAuthorizeClient('https://client.example/meta.json', '203.0.113.9')).toBe(
      client,
    )
    expect(mockResolveClient).toHaveBeenCalledWith(
      'https://client.example/meta.json',
      '203.0.113.9',
    )
  })

  it('answers null for an unknown client', async () => {
    mockResolveClient.mockResolvedValue(null)
    expect(await resolveAuthorizeClient('dcr_none', '203.0.113.9')).toBeNull()
  })
})

describe('limitAuthorize', () => {
  it('limits per user on its own limiter under the oauth-az key and fails closed (§9)', async () => {
    mockCheck.mockResolvedValue('unavailable')
    expect(await limitAuthorize('user-1')).toBe('unavailable')
    expect(mockCheck).toHaveBeenCalledWith('oauth-az:u:user-1', {
      failClosed: true,
      limiter: authorizeLimiter,
    })
  })
})

describe('limitAuthorizePage', () => {
  it('limits GET /oauth/authorize per caller IP on its own limiter and fails closed', async () => {
    mockCheck.mockResolvedValue('unavailable')
    expect(await limitAuthorizePage('203.0.113.9')).toBe('unavailable')
    expect(mockCheck).toHaveBeenCalledWith('oauth-az:ip:203.0.113.9', {
      failClosed: true,
      limiter: authorizePageLimiter,
    })
  })
})
