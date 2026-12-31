// The Redis half of deleting an account: the chat turn lock, the rate-limit
// windows and the limiters' analytics that carry the person's id. The windows
// and the lock expire on their own within the hour, so a failure here costs
// nothing the person can see and never fails the deletion. The analytics have
// no expiry, so this is what removes them.
import 'server-only'

import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import {
  apiReadRatelimit,
  apiWriteRatelimit,
  blockerReadRatelimit,
  googleDisconnectRatelimit,
  googleSyncNowRatelimit,
  mcpReadRatelimit,
  mcpTokenRatelimit,
  mcpWriteRatelimit,
  oauthAuthorizeRatelimit,
  openedCountRatelimit,
  ratelimit,
  redeemRatelimit,
  redis,
} from '@/lib/redis'
import { clearChatTurnLock } from '@/server/chat-turn-lock'

/** The person waits for this, so an unreachable Redis is given up on. */
export const REDIS_CLEANUP_TIMEOUT_MS = 5000

interface SpentKey {
  readonly limiter: { resetUsedTokens(identifier: string): Promise<void> }
  readonly identifier: string
}

/**
 * Every limiter key a person can have spent (`src/lib/redis.ts` names the
 * limiters). redis.test.ts fails when a limiter is added and is neither here
 * nor listed there as not keyed on a person.
 */
function spentKeys(userId: string, accessTokenIds: readonly string[]): readonly SpentKey[] {
  return [
    { limiter: ratelimit, identifier: userId },
    { limiter: ratelimit, identifier: `feedback:${userId}` },
    { limiter: redeemRatelimit, identifier: `promo-redeem:${userId}` },
    { limiter: googleSyncNowRatelimit, identifier: userId },
    { limiter: googleDisconnectRatelimit, identifier: userId },
    { limiter: openedCountRatelimit, identifier: userId },
    { limiter: oauthAuthorizeRatelimit, identifier: `oauth-az:u:${userId}` },
    { limiter: mcpReadRatelimit, identifier: `mcp:u:${userId}` },
    { limiter: mcpWriteRatelimit, identifier: `mcp-w:u:${userId}` },
    { limiter: apiReadRatelimit, identifier: `api:u:${userId}` },
    { limiter: apiWriteRatelimit, identifier: `api-w:u:${userId}` },
    { limiter: blockerReadRatelimit, identifier: `blocker:u:${userId}` },
    ...accessTokenIds.map((id) => ({ limiter: mcpTokenRatelimit, identifier: `mcp:t:${id}` })),
  ]
}

// @upstash/ratelimit counts each identifier once an hour in a sorted set named
// `<limiter prefix>:events:<hour>`, and has no call that takes one out.
const ANALYTICS_KEYS = '*ratelimit*:events:*'
// In blocks of 1000: Lua unpacks at most about 8000 values into one call.
const FORGET_SCRIPT = `
local cursor = '0'
repeat
  local page = redis.call('SCAN', cursor, 'MATCH', KEYS[1], 'COUNT', 1000)
  cursor = page[1]
  for _, key in ipairs(page[2]) do
    if string.match(key, ':events:%d+$') then
      for first = 1, #ARGV, 1000 do
        redis.call('ZREM', key, unpack(ARGV, first, math.min(first + 999, #ARGV)))
      end
    end
  end
until cursor == '0'
return 1`

/** The analytics members of these identifiers, exactly as the library writes them. */
function analyticsMembers(keys: readonly SpentKey[]): string[] {
  const identifiers = [...new Set(keys.map((key) => key.identifier))]
  return identifiers.flatMap((identifier) =>
    [true, false].map((success) => JSON.stringify({ identifier, success })),
  )
}

function logLeft(userId: string, step: string, failure: { readonly errorName?: string }): void {
  logger.warn(
    { event: 'account_redis_not_cleared', userId, step, ...failure },
    'Account deleted; a Redis entry was left to expire',
  )
}

/**
 * Removes what Redis holds under the person's id. Call it once their row is
 * gone, with the ids of the access tokens they had. Never throws, and gives up
 * after `REDIS_CLEANUP_TIMEOUT_MS`; a failure is logged by class name only.
 */
export async function clearAccountRedis(
  userId: string,
  accessTokenIds: readonly string[],
): Promise<void> {
  const keys = spentKeys(userId, accessTokenIds)
  // An Upstash error can carry the command it failed on, so only its name is kept.
  const attempt = async (step: string, work: () => Promise<unknown>): Promise<void> => {
    try {
      await work()
    } catch (error) {
      logLeft(userId, step, { errorName: errorName(error) })
    }
  }
  const work = Promise.all([
    clearChatTurnLock(userId),
    ...keys.map(({ limiter, identifier }) =>
      attempt('limits', () => limiter.resetUsedTokens(identifier)),
    ),
    attempt('analytics', () => redis.eval(FORGET_SCRIPT, [ANALYTICS_KEYS], analyticsMembers(keys))),
  ])
  let timer: ReturnType<typeof setTimeout> | undefined
  const gaveUp = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      logLeft(userId, 'timeout', {})
      resolve()
    }, REDIS_CLEANUP_TIMEOUT_MS)
  })
  await Promise.race([work, gaveUp])
  clearTimeout(timer)
}
