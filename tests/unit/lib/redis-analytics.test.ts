import { beforeAll, describe, expect, it, vi } from 'vitest'

interface RatelimitConfig {
  readonly prefix?: string
  readonly analytics?: boolean
}

const configs = vi.hoisted(() => new Map<string, RatelimitConfig>())

vi.mock('@upstash/redis', () => ({ Redis: class {} }))
vi.mock('@upstash/ratelimit', () => ({
  Ratelimit: class {
    static slidingWindow(): string {
      return 'window'
    }
    constructor(config: RatelimitConfig) {
      configs.set(config.prefix ?? 'default', config)
    }
  },
}))
vi.mock('@/env', () => ({
  env: { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'token' },
}))

// The ONLY limiters allowed analytics: their identifier is a user id or a
// client id, never a client IP (issue #844; the privacy page covers only host
// request logs). Every other limiter, so any new IP-keyed one, must have
// analytics off. 'default' is the shared limiter, which has no prefix.
const ANALYTICS_ALLOWED = [
  'default',
  'ratelimit:promo-redeem',
  'ratelimit:oauth-authorize',
  'ratelimit:mcp-read',
  'ratelimit:mcp-token',
  'ratelimit:mcp-write',
  'ratelimit:api-read',
  'ratelimit:api-write',
]

describe('rate limiter analytics', () => {
  beforeAll(async () => {
    await import('@/lib/redis')
  })

  it('finds every allowlisted limiter, so the list cannot go stale', () => {
    expect([...configs.keys()]).toEqual(expect.arrayContaining(ANALYTICS_ALLOWED))
  })

  it('keeps analytics off for every limiter outside the allowlist', () => {
    const offenders = [...configs.entries()]
      .filter(([prefix]) => !ANALYTICS_ALLOWED.includes(prefix))
      .filter(([, config]) => config.analytics !== false)
      .map(([prefix]) => prefix)
    expect(offenders).toEqual([])
  })
})
