// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({
  prefixes: new Set<string>(),
  spent: [] as string[],
  reset: vi.fn<(key: string) => Promise<void>>(),
  del: vi.fn<(key: string) => Promise<number>>(),
  eval: vi.fn<(script: string, keys: string[], args: string[]) => Promise<unknown>>(),
}))

vi.mock('@upstash/redis', () => ({
  Redis: class {
    del = store.del
    eval = store.eval
    set = () => Promise.resolve('OK')
  },
}))
// The real limiters of src/lib/redis.ts over a stand-in that records which
// key each one spends and which it resets, as `<limiter prefix> <identifier>`.
vi.mock('@upstash/ratelimit', () => ({
  Ratelimit: class {
    static slidingWindow(): string {
      return 'window'
    }
    readonly prefix: string
    constructor(config: { readonly prefix?: string }) {
      this.prefix = config.prefix ?? 'default'
      store.prefixes.add(this.prefix)
    }
    limit = (identifier: string) => {
      store.spent.push(`${this.prefix} ${identifier}`)
      return Promise.resolve({ success: true })
    }
    resetUsedTokens = (identifier: string) => store.reset(`${this.prefix} ${identifier}`)
  },
}))
vi.mock('@/env', () => ({
  env: { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'token' },
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }))

import { logger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import {
  googleDisconnectRatelimit,
  googleSyncNowRatelimit,
  openedCountRatelimit,
} from '@/lib/redis'
import { limitAuthorize } from '@/server/oauth/authorize-seams'
import {
  apiReadLimit,
  apiWriteLimit,
  blockerReadLimit,
  mcpReadLimit,
  mcpTokenLimit,
  mcpWriteLimit,
} from '@/server/oauth/limits'
import { REDIS_CLEANUP_TIMEOUT_MS, clearAccountRedis } from './redis'

const USER = 'user-1'
const TOKENS = ['token-1', 'token-2']

/** Limiters keyed on a caller IP, a bearer hash or an app: no key names a person. */
const NOT_PER_PERSON = [
  'ratelimit:api-ip',
  'ratelimit:api-bearer',
  'ratelimit:oauth-token',
  'ratelimit:oauth-refresh',
  'ratelimit:oauth-revoke',
  'ratelimit:oauth-register',
  'ratelimit:cimd-fetch',
  'ratelimit:oauth-authorize-page',
  'ratelimit:mcp-ip',
  'ratelimit:mcp-bearer',
  'ratelimit:client-errors',
]

// An Upstash error can carry the command it failed on; only its class name is logged.
function upstashDown(): Error {
  const error = new Error(`command failed: DEL chat-turn:${USER}`)
  error.name = 'UpstashError'
  return error
}

function resetKeys(): string[] {
  return store.reset.mock.calls.map(([key]) => key)
}

describe('clearing an account from Redis', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    store.spent.length = 0
    store.reset.mockResolvedValue()
    store.del.mockResolvedValue(1)
    store.eval.mockResolvedValue(1)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('drops the chat turn lock and resets every limiter key the person can have spent', async () => {
    await clearAccountRedis(USER, TOKENS)
    expect(store.del).toHaveBeenCalledExactlyOnceWith(`chat-turn:${USER}`)
    expect(resetKeys().sort()).toEqual(
      [
        `default ${USER}`,
        `default feedback:${USER}`,
        `ratelimit:promo-redeem promo-redeem:${USER}`,
        `ratelimit:google-sync-now ${USER}`,
        `ratelimit:google-disconnect ${USER}`,
        `ratelimit:opened-count ${USER}`,
        `ratelimit:oauth-authorize oauth-az:u:${USER}`,
        `ratelimit:mcp-read mcp:u:${USER}`,
        `ratelimit:mcp-write mcp-w:u:${USER}`,
        `ratelimit:api-read api:u:${USER}`,
        `ratelimit:api-write api-w:u:${USER}`,
        `ratelimit:blocker-read blocker:u:${USER}`,
        'ratelimit:mcp-token mcp:t:token-1',
        'ratelimit:mcp-token mcp:t:token-2',
      ].sort(),
    )
  })

  it('names the keys the limits themselves spend', async () => {
    await Promise.all([
      checkRateLimit(USER),
      checkRateLimit(USER, { limiter: googleSyncNowRatelimit }),
      checkRateLimit(USER, { limiter: googleDisconnectRatelimit }),
      checkRateLimit(USER, { limiter: openedCountRatelimit }),
      limitAuthorize(USER),
      mcpReadLimit(USER),
      mcpWriteLimit(USER),
      apiReadLimit(USER),
      apiWriteLimit(USER),
      blockerReadLimit(USER),
      ...TOKENS.map((id) => mcpTokenLimit(id)),
    ])
    await clearAccountRedis(USER, TOKENS)
    expect(resetKeys()).toEqual(expect.arrayContaining(store.spent))
    // These two are built where they are spent, behind the session.
    const source = (file: string) =>
      readFileSync(path.join(process.cwd(), 'src/server', file), 'utf8')
    expect(source('feedback.ts')).toContain("RATE_LIMIT_KEY_PREFIX = 'feedback:'")
    expect(source('actions/promotions.ts')).toContain('`promo-redeem:${userId}`')
  })

  it('covers every limiter there is, or names it as not keyed on a person', async () => {
    await clearAccountRedis(USER, TOKENS)
    const covered = new Set(resetKeys().map((key) => key.split(' ')[0]))
    expect([...covered, ...NOT_PER_PERSON].sort()).toEqual([...store.prefixes].sort())
  })

  it('takes the same identifiers out of the limiters’ hourly analytics', async () => {
    await clearAccountRedis(USER, ['token-1'])
    expect(store.eval).toHaveBeenCalledOnce()
    const [script, keys, members] = store.eval.mock.calls[0]!
    expect(script).toContain('ZREM')
    expect(keys).toEqual(['*ratelimit*:events:*'])
    expect(members).toContain(`{"identifier":"${USER}","success":true}`)
    expect(members).toContain(`{"identifier":"mcp:t:token-1","success":false}`)
    // Allowed and refused, for each of the ten different identifiers.
    expect(new Set(members).size).toBe(20)
    expect(members).toHaveLength(20)
  })

  it('does the rest when one part fails, and logs that part by name only', async () => {
    store.del.mockRejectedValueOnce(upstashDown())
    store.reset.mockRejectedValueOnce(upstashDown())
    store.eval.mockRejectedValueOnce(upstashDown())
    await expect(clearAccountRedis(USER, [])).resolves.toBeUndefined()
    expect(store.reset).toHaveBeenCalledTimes(12)
    expect(vi.mocked(logger.warn).mock.calls).toEqual([
      [
        {
          event: 'account_redis_not_cleared',
          userId: USER,
          step: 'limits',
          errorName: 'UpstashError',
        },
        'Account deleted; a Redis entry was left to expire',
      ],
      [
        {
          event: 'account_redis_not_cleared',
          userId: USER,
          step: 'analytics',
          errorName: 'UpstashError',
        },
        'Account deleted; a Redis entry was left to expire',
      ],
    ])
  })

  it('stops waiting for a Redis that never answers', async () => {
    vi.useFakeTimers()
    store.eval.mockReturnValueOnce(new Promise(() => undefined))
    let done = false
    const clearing = clearAccountRedis(USER, []).then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(REDIS_CLEANUP_TIMEOUT_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await clearing
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      { event: 'account_redis_not_cleared', userId: USER, step: 'timeout' },
      'Account deleted; a Redis entry was left to expire',
    )
  })
})
