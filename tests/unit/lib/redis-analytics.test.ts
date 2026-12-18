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

// Limiters whose identifier carries a client IP (`ip:` keys), so Upstash
// analytics must never record them (issue #844; the privacy page covers only
// host request logs).
const IP_KEYED_PREFIXES = [
  'ratelimit:oauth-token',
  'ratelimit:oauth-revoke',
  'ratelimit:oauth-register',
  'ratelimit:cimd-fetch',
  'ratelimit:oauth-authorize-page',
  'ratelimit:mcp-ip',
  'ratelimit:client-errors',
]

describe('rate limiter analytics', () => {
  beforeAll(async () => {
    await import('@/lib/redis')
  })

  it.each(IP_KEYED_PREFIXES)('%s keeps analytics off', (prefix) => {
    expect(configs.get(prefix)?.analytics).toBe(false)
  })
})
