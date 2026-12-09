import { beforeEach, describe, expect, it, vi } from 'vitest'

// The two seams the browser half of the AS calls through (cybond-specs#37):
// the client lookup (CIMD fetch plugs in here) and the authorize limiter.

const { mockFindClient, mockCheck } = vi.hoisted(() => ({
  mockFindClient: vi.fn(),
  mockCheck: vi.fn(),
}))

vi.mock('./store', () => ({ findClient: mockFindClient }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheck }))

import { limitAuthorize, resolveAuthorizeClient } from './authorize-seams'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('resolveAuthorizeClient', () => {
  it('answers the stored client', async () => {
    const client = { id: 'dcr_abc' }
    mockFindClient.mockResolvedValue(client)
    expect(await resolveAuthorizeClient('dcr_abc')).toBe(client)
    expect(mockFindClient).toHaveBeenCalledWith('dcr_abc')
  })

  it('answers null for an unknown client', async () => {
    mockFindClient.mockResolvedValue(null)
    expect(await resolveAuthorizeClient('dcr_none')).toBeNull()
  })
})

describe('limitAuthorize', () => {
  it('limits per user under the oauth-az key and fails closed (§9)', async () => {
    mockCheck.mockResolvedValue('unavailable')
    expect(await limitAuthorize('user-1')).toBe('unavailable')
    expect(mockCheck).toHaveBeenCalledWith('oauth-az:u:user-1', { failClosed: true })
  })
})
