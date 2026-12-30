import { beforeEach, describe, expect, it, vi } from 'vitest'

// Which limiters note activity for the reminder sender: exactly the ones a
// signed-in request that may write a reminder passes. An IP-keyed limiter must
// not, or anonymous traffic would keep the sender reading the database.

const set = vi.hoisted(() => vi.fn())

vi.mock('@upstash/redis', () => ({
  Redis: class {
    set = set
  },
}))
vi.mock('@upstash/ratelimit', () => ({
  Ratelimit: class {
    static slidingWindow(): string {
      return 'window'
    }
    limit(): Promise<{ success: boolean }> {
      return Promise.resolve({ success: true })
    }
  },
}))
vi.mock('@/env', () => ({
  env: { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'token' },
}))

interface Limits {
  limit(identifier: string): Promise<unknown>
}

function isLimiter(value: unknown): value is Limits {
  return typeof value === 'object' && value !== null && 'limit' in value
}

/** The limiter exports that note activity, each tried on a fresh module. */
async function notingLimiters(): Promise<readonly string[]> {
  const names = Object.entries(await import('@/lib/redis'))
    .filter(([, value]) => isLimiter(value))
    .map(([name]) => name)
  const noting: string[] = []
  for (const name of names) {
    vi.resetModules()
    set.mockClear()
    const limiter = (Object.entries(await import('@/lib/redis')) as [string, unknown][]).find(
      ([key]) => key === name,
    )?.[1]
    if (isLimiter(limiter)) await limiter.limit('id')
    if (set.mock.calls.length > 0) noting.push(name)
  }
  return noting.sort()
}

beforeEach(() => {
  set.mockReset().mockResolvedValue('OK')
})

describe('rate limiters that note reminder activity', () => {
  it('are the shared, the Sync now, the MCP request and the API request limiter, and no other', async () => {
    await expect(notingLimiters()).resolves.toEqual([
      'apiReadRatelimit',
      'googleSyncNowRatelimit',
      'mcpReadRatelimit',
      'ratelimit',
    ])
  })
})
