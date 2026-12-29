// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// §9 rate-limit seams for the authorization server, and §11 "Limiter
// outage": credential minting (code exchange and refresh), registration and
// CIMD fetches fail CLOSED; revocation and the MCP read limits fail OPEN. Each
// limiter here throws or answers as a stub; the real windows live in
// src/lib/redis.ts.

const limiters = vi.hoisted(() => ({
  oauthTokenRatelimit: { limit: vi.fn() },
  oauthRefreshRatelimit: { limit: vi.fn() },
  oauthRevokeRatelimit: { limit: vi.fn() },
  oauthRegisterRatelimit: { limit: vi.fn() },
  cimdFetchRatelimit: { limit: vi.fn() },
  mcpIpRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  apiIpRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  apiBearerRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  apiReadRatelimit: { limit: vi.fn() },
  apiWriteRatelimit: { limit: vi.fn() },
  mcpBearerRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  mcpReadRatelimit: { limit: vi.fn() },
  mcpTokenRatelimit: { limit: vi.fn() },
  mcpWriteRatelimit: { limit: vi.fn() },
  blockerReadRatelimit: { limit: vi.fn() },
  ratelimit: { limit: vi.fn() },
}))
const reportError = vi.hoisted(() => vi.fn())

vi.mock('@/lib/redis', () => limiters)
vi.mock('@/lib/report-error', () => ({ reportError }))

import { hashSecret } from './crypto'
import {
  apiBearerPeek,
  apiBearerSpend,
  apiIpPeek,
  apiIpSpend,
  apiReadLimit,
  apiWriteLimit,
  blockerReadLimit,
  cimdFetchLimit,
  mcpBearerPeek,
  mcpBearerSpend,
  mcpIpPeek,
  mcpIpSpend,
  mcpReadLimit,
  mcpTokenLimit,
  mcpWriteLimit,
  registerLimit,
  revokeLimit,
  tokenMintLimit,
  tokenRefreshLimit,
} from './limits'

const OK = { success: true }
const OVER = { success: false }
const outage = (): Promise<never> => Promise.reject(new Error('upstash down'))

beforeEach(() => {
  vi.clearAllMocks()
  for (const limiter of Object.values(limiters)) limiter.limit.mockResolvedValue(OK)
})

/** A limiter that counts per key and refuses past `max`, like the real sliding window. */
function countingLimiter(max: number): (key: string) => Promise<{ success: boolean }> {
  const counts = new Map<string, number>()
  return async (key) => {
    const count = (counts.get(key) ?? 0) + 1
    counts.set(key, count)
    return { success: count <= max }
  }
}

const TOKEN_PER_IP = 30
const REFRESH_PER_IP = 300

describe('tokenMintLimit (code exchange)', () => {
  it('checks the caller IP alone on the token limiter: the body client_id is never a key', async () => {
    expect(await tokenMintLimit('203.0.113.9')).toBe('ok')
    expect(limiters.oauthTokenRatelimit.limit.mock.calls).toEqual([['oauth-tok:ip:203.0.113.9']])
    expect(limiters.oauthRefreshRatelimit.limit).not.toHaveBeenCalled()
    expect(limiters.ratelimit.limit).not.toHaveBeenCalled()
  })

  it('never refuses many requests for one shared client from different IPs', async () => {
    limiters.oauthTokenRatelimit.limit.mockImplementation(countingLimiter(TOKEN_PER_IP))
    const outcomes = await Promise.all(
      Array.from({ length: TOKEN_PER_IP * 4 }, (_, i) => tokenMintLimit(`198.51.100.${i}`)),
    )
    expect(outcomes.every((outcome) => outcome === 'ok')).toBe(true)
  })

  it('still refuses one IP over its limit', async () => {
    limiters.oauthTokenRatelimit.limit.mockImplementation(countingLimiter(TOKEN_PER_IP))
    for (let i = 0; i < TOKEN_PER_IP; i += 1) {
      expect(await tokenMintLimit('203.0.113.9')).toBe('ok')
    }
    expect(await tokenMintLimit('203.0.113.9')).toBe('limited')
  })

  it('fails CLOSED when the limiter is down: no token is minted unbounded', async () => {
    limiters.oauthTokenRatelimit.limit.mockImplementation(outage)
    expect(await tokenMintLimit('203.0.113.9')).toBe('unavailable')
    expect(reportError).toHaveBeenCalled()
  })
})

describe('tokenRefreshLimit', () => {
  const IP = '203.0.113.9'

  it('checks the caller IP alone on its own refresh limiter, apart from code exchange', async () => {
    expect(await tokenRefreshLimit(IP)).toBe('ok')
    expect(limiters.oauthRefreshRatelimit.limit.mock.calls).toEqual([[`oauth-rt:ip:${IP}`]])
    expect(limiters.oauthTokenRatelimit.limit).not.toHaveBeenCalled()
    expect(limiters.ratelimit.limit).not.toHaveBeenCalled()
  })

  // A hosted client refreshes every user's 30-minute token from one egress
  // IP: its refreshes must not meet the code-exchange cap, and must not spend
  // the code-exchange bucket either.
  it('lets one egress IP refresh far past the code-exchange cap while code exchange stays capped', async () => {
    limiters.oauthTokenRatelimit.limit.mockImplementation(countingLimiter(TOKEN_PER_IP))
    limiters.oauthRefreshRatelimit.limit.mockImplementation(countingLimiter(REFRESH_PER_IP))
    for (let i = 0; i < REFRESH_PER_IP; i += 1) {
      expect(await tokenRefreshLimit(IP)).toBe('ok')
    }
    for (let i = 0; i < TOKEN_PER_IP; i += 1) {
      expect(await tokenMintLimit(IP)).toBe('ok')
    }
    expect(await tokenMintLimit(IP)).toBe('limited')
    expect(await tokenRefreshLimit(IP)).toBe('limited')
  })

  it('code exchanges never spend the refresh allowance', async () => {
    limiters.oauthTokenRatelimit.limit.mockImplementation(countingLimiter(TOKEN_PER_IP))
    limiters.oauthRefreshRatelimit.limit.mockImplementation(countingLimiter(REFRESH_PER_IP))
    for (let i = 0; i <= TOKEN_PER_IP; i += 1) await tokenMintLimit(IP)
    expect(await tokenMintLimit(IP)).toBe('limited')
    expect(await tokenRefreshLimit(IP)).toBe('ok')
  })

  it('fails CLOSED when the limiter is down: no token is refreshed unbounded', async () => {
    limiters.oauthRefreshRatelimit.limit.mockImplementation(outage)
    expect(await tokenRefreshLimit(IP)).toBe('unavailable')
    expect(reportError).toHaveBeenCalled()
  })
})

describe('registerLimit', () => {
  it('keys DCR by IP on its own limiter', async () => {
    expect(await registerLimit('203.0.113.9')).toBe('ok')
    expect(limiters.oauthRegisterRatelimit.limit).toHaveBeenCalledWith('dcr:ip:203.0.113.9')
  })

  it('fails CLOSED when the limiter is down', async () => {
    limiters.oauthRegisterRatelimit.limit.mockImplementation(outage)
    expect(await registerLimit('203.0.113.9')).toBe('unavailable')
  })
})

describe('cimdFetchLimit', () => {
  const ID = 'https://client.example/meta.json'

  it('keys outbound metadata fetches by the caller IP, then the full client id', async () => {
    expect(await cimdFetchLimit('203.0.113.9', ID)).toBe('ok')
    expect(limiters.cimdFetchRatelimit.limit.mock.calls).toEqual([
      ['cimd:ip:203.0.113.9'],
      [`cimd:id:${ID}`],
    ])
  })

  it('stops at an IP over its limit without counting the client id', async () => {
    limiters.cimdFetchRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await cimdFetchLimit('203.0.113.9', ID)).toBe('limited')
    expect(limiters.cimdFetchRatelimit.limit).toHaveBeenCalledOnce()
  })

  it('never drains one host: random paths on it each have their own bucket', async () => {
    limiters.cimdFetchRatelimit.limit.mockImplementation(countingLimiter(1))
    expect(await cimdFetchLimit('198.51.100.1', 'https://client.example/a')).toBe('ok')
    expect(await cimdFetchLimit('198.51.100.2', 'https://client.example/b')).toBe('ok')
    expect(await cimdFetchLimit('198.51.100.3', ID)).toBe('ok')
  })

  it('fails CLOSED when the limiter is down: no unbounded outbound requests', async () => {
    limiters.cimdFetchRatelimit.limit.mockImplementation(outage)
    expect(await cimdFetchLimit('203.0.113.9', ID)).toBe('unavailable')
  })
})

describe('revokeLimit', () => {
  it('keys revocation by IP on its own limiter', async () => {
    limiters.oauthRevokeRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await revokeLimit('203.0.113.9')).toBe('limited')
    expect(limiters.oauthRevokeRatelimit.limit).toHaveBeenCalledWith('oauth-rv:ip:203.0.113.9')
  })

  it('fails OPEN when the limiter is down: revoking must still work', async () => {
    limiters.oauthRevokeRatelimit.limit.mockImplementation(outage)
    expect(await revokeLimit('203.0.113.9')).toBe('ok')
    expect(reportError).toHaveBeenCalled()
  })
})

describe('mcpIpPeek and mcpIpSpend: one /api/mcp IP bucket, spent only by failed bearers', () => {
  const IP = '203.0.113.7'

  it('peeks the caller IP bucket read-only: nothing is spent', async () => {
    limiters.mcpIpRatelimit.getRemaining.mockResolvedValueOnce({
      remaining: 5,
      reset: 0,
      limit: 120,
    })
    expect(await mcpIpPeek(IP)).toBe('ok')
    expect(limiters.mcpIpRatelimit.getRemaining).toHaveBeenCalledWith(`mcp:ip:${IP}`)
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
    expect(limiters.ratelimit.limit).not.toHaveBeenCalled()
  })

  it('peeks "limited" once the bucket is empty', async () => {
    limiters.mcpIpRatelimit.getRemaining.mockResolvedValueOnce({
      remaining: 0,
      reset: 0,
      limit: 120,
    })
    expect(await mcpIpPeek(IP)).toBe('limited')
  })

  it('spends one unit from the SAME key the peek reads', async () => {
    limiters.mcpIpRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await mcpIpSpend(IP)).toBe('limited')
    expect(limiters.mcpIpRatelimit.limit).toHaveBeenCalledWith(`mcp:ip:${IP}`)
    expect(limiters.ratelimit.limit).not.toHaveBeenCalled()
  })

  it('both fail OPEN when the limiter is down (MCP reads fail open)', async () => {
    limiters.mcpIpRatelimit.getRemaining.mockImplementation(outage)
    limiters.mcpIpRatelimit.limit.mockImplementation(outage)
    expect(await mcpIpPeek(IP)).toBe('ok')
    expect(await mcpIpSpend(IP)).toBe('ok')
    expect(reportError).toHaveBeenCalledTimes(2)
  })
})

describe('mcpBearerPeek and mcpBearerSpend: one bucket per bearer, keyed by its hash', () => {
  const TOKEN = `cyb_at_${'b'.repeat(43)}`
  const KEY = `mcp:th:${hashSecret(`mcp-bucket:${TOKEN}`)}`

  it('peeks the bearer bucket read-only under a domain-separated hash, never the raw token or its lookup hash', async () => {
    limiters.mcpBearerRatelimit.getRemaining.mockResolvedValueOnce({
      remaining: 5,
      reset: 0,
      limit: 60,
    })
    expect(await mcpBearerPeek(TOKEN)).toBe('ok')
    expect(limiters.mcpBearerRatelimit.getRemaining.mock.calls).toEqual([[KEY]])
    expect(KEY).not.toContain(TOKEN)
    // Never the stored token hash `findAccessToken` looks up: a logged key is not that value.
    expect(KEY).not.toContain(hashSecret(TOKEN))
    expect(limiters.mcpBearerRatelimit.limit).not.toHaveBeenCalled()
    expect(limiters.mcpIpRatelimit.getRemaining).not.toHaveBeenCalled()
  })

  it('peeks "limited" once the bucket is empty', async () => {
    limiters.mcpBearerRatelimit.getRemaining.mockResolvedValueOnce({
      remaining: 0,
      reset: 0,
      limit: 60,
    })
    expect(await mcpBearerPeek(TOKEN)).toBe('limited')
  })

  it('spends one unit from the SAME key the peek reads, and never the IP bucket', async () => {
    limiters.mcpBearerRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await mcpBearerSpend(TOKEN)).toBe('limited')
    expect(limiters.mcpBearerRatelimit.limit.mock.calls).toEqual([[KEY]])
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
  })

  it('both fail OPEN when the limiter is down (MCP reads fail open)', async () => {
    limiters.mcpBearerRatelimit.getRemaining.mockImplementation(outage)
    limiters.mcpBearerRatelimit.limit.mockImplementation(outage)
    expect(await mcpBearerPeek(TOKEN)).toBe('ok')
    expect(await mcpBearerSpend(TOKEN)).toBe('ok')
    expect(limiters.mcpBearerRatelimit.getRemaining).toHaveBeenCalledWith(KEY)
    expect(limiters.mcpBearerRatelimit.limit).toHaveBeenCalledWith(KEY)
    expect(reportError).toHaveBeenCalledTimes(2)
  })
})

describe('mcpReadLimit', () => {
  it('keys every /api/mcp request by user on its own limiter', async () => {
    limiters.mcpReadRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await mcpReadLimit('user-1')).toBe('limited')
    expect(limiters.mcpReadRatelimit.limit).toHaveBeenCalledWith('mcp:u:user-1')
    expect(limiters.ratelimit.limit).not.toHaveBeenCalled()
  })

  it('fails OPEN when the limiter is down (ruling: MCP reads fail open)', async () => {
    limiters.mcpReadRatelimit.limit.mockImplementation(outage)
    expect(await mcpReadLimit('user-1')).toBe('ok')
    expect(reportError).toHaveBeenCalled()
  })
})

describe('mcpTokenLimit', () => {
  it('keys every /api/mcp request by access token id on its own limiter', async () => {
    limiters.mcpTokenRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await mcpTokenLimit('token-1')).toBe('limited')
    expect(limiters.mcpTokenRatelimit.limit).toHaveBeenCalledWith('mcp:t:token-1')
    expect(limiters.ratelimit.limit).not.toHaveBeenCalled()
  })

  it('fails OPEN when the limiter is down (design §9: per token fails open)', async () => {
    limiters.mcpTokenRatelimit.limit.mockImplementation(outage)
    expect(await mcpTokenLimit('token-1')).toBe('ok')
    expect(reportError).toHaveBeenCalled()
  })
})

describe('blockerReadLimit', () => {
  it('keys every /api/site-blocking request by user on its own limiter', async () => {
    limiters.blockerReadRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await blockerReadLimit('user-1')).toBe('limited')
    expect(limiters.blockerReadRatelimit.limit).toHaveBeenCalledWith('blocker:u:user-1')
    expect(limiters.mcpReadRatelimit.limit).not.toHaveBeenCalled()
  })

  it('fails OPEN when the limiter is down, as the other reads do', async () => {
    limiters.blockerReadRatelimit.limit.mockImplementation(outage)
    expect(await blockerReadLimit('user-1')).toBe('ok')
    expect(reportError).toHaveBeenCalled()
  })
})

describe('mcpWriteLimit', () => {
  it('keys each MCP write by user on its own limiter', async () => {
    limiters.mcpWriteRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await mcpWriteLimit('user-1')).toBe('limited')
    expect(limiters.mcpWriteRatelimit.limit).toHaveBeenCalledWith('mcp-w:u:user-1')
    expect(limiters.ratelimit.limit).not.toHaveBeenCalled()
  })

  it('fails CLOSED when the limiter is down (ruling: MCP writes fail closed)', async () => {
    limiters.mcpWriteRatelimit.limit.mockImplementation(outage)
    expect(await mcpWriteLimit('user-1')).toBe('unavailable')
    expect(reportError).toHaveBeenCalled()
  })
})

describe('the /api/v1 limits: the MCP buckets again, under keys of their own', () => {
  const TOKEN = `cyb_at_${'c'.repeat(43)}`
  const BEARER_KEY = `api:th:${hashSecret(`api-bucket:${TOKEN}`)}`
  const spent = { remaining: 0, reset: 0, limit: 1 }

  it('peeks and spends the caller IP on one key', async () => {
    limiters.apiIpRatelimit.getRemaining.mockResolvedValueOnce(spent)
    limiters.apiIpRatelimit.limit.mockResolvedValueOnce(OK)
    expect(await apiIpPeek('203.0.113.9')).toBe('limited')
    expect(await apiIpSpend('203.0.113.9')).toBe('ok')
    expect(limiters.apiIpRatelimit.getRemaining).toHaveBeenCalledWith('api:ip:203.0.113.9')
    expect(limiters.apiIpRatelimit.limit).toHaveBeenCalledWith('api:ip:203.0.113.9')
  })

  it('peeks and spends a bearer under a hash that is neither the token nor its lookup hash', async () => {
    limiters.apiBearerRatelimit.getRemaining.mockResolvedValueOnce(spent)
    limiters.apiBearerRatelimit.limit.mockResolvedValueOnce(OK)
    expect(await apiBearerPeek(TOKEN)).toBe('limited')
    expect(await apiBearerSpend(TOKEN)).toBe('ok')
    expect(limiters.apiBearerRatelimit.getRemaining).toHaveBeenCalledWith(BEARER_KEY)
    expect(limiters.apiBearerRatelimit.limit).toHaveBeenCalledWith(BEARER_KEY)
    expect(BEARER_KEY).not.toContain(TOKEN)
    expect(BEARER_KEY).not.toContain(hashSecret(TOKEN))
    expect(BEARER_KEY).not.toContain(hashSecret(`mcp-bucket:${TOKEN}`))
  })

  it('keys every request and every write by user', async () => {
    limiters.apiReadRatelimit.limit.mockResolvedValueOnce(OVER)
    limiters.apiWriteRatelimit.limit.mockResolvedValueOnce(OVER)
    expect(await apiReadLimit('user-1')).toBe('limited')
    expect(await apiWriteLimit('user-1')).toBe('limited')
    expect(limiters.apiReadRatelimit.limit).toHaveBeenCalledWith('api:u:user-1')
    expect(limiters.apiWriteRatelimit.limit).toHaveBeenCalledWith('api-w:u:user-1')
  })

  it('all but the write one fail OPEN when the limiter is down', async () => {
    limiters.apiIpRatelimit.getRemaining.mockImplementation(outage)
    limiters.apiIpRatelimit.limit.mockImplementation(outage)
    limiters.apiBearerRatelimit.getRemaining.mockImplementation(outage)
    limiters.apiBearerRatelimit.limit.mockImplementation(outage)
    limiters.apiReadRatelimit.limit.mockImplementation(outage)
    expect([
      await apiIpPeek('ip'),
      await apiIpSpend('ip'),
      await apiBearerPeek(TOKEN),
      await apiBearerSpend(TOKEN),
      await apiReadLimit('user-1'),
    ]).toEqual(['ok', 'ok', 'ok', 'ok', 'ok'])
  })

  it('writes fail CLOSED when the limiter is down, as MCP writes do', async () => {
    limiters.apiWriteRatelimit.limit.mockImplementation(outage)
    expect(await apiWriteLimit('user-1')).toBe('unavailable')
  })
})
