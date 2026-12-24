import { createHash, randomUUID } from 'node:crypto'
import { acquireRedisLock, type RedisLock } from '@/server/redis-lock'

// Google keeps one grant per Google account and app, whoever connected it, and a
// revoke ends it for all of them (cybond-specs#63). So the look at who has an
// account, a revoke of it and the storing of a new grant for it take turns.
// A PLAIN server-only module, never 'use server'.

const LOCK_NAME = 'google account lock'
const KEY_PREFIX = 'google-account:'
/**
 * Outlasts a revoke that timed out (10 s, `google-revoke.ts`) by enough for
 * Google to finish it: that lock is left to lapse, never released. So a revoke
 * goes out only while most of it is left.
 */
export const GOOGLE_ACCOUNT_LOCK_TTL_MS = 60_000
/** Another holder is done within a second, unless Google is slow. */
export const GOOGLE_ACCOUNT_LOCK_WAIT_MS = 3_000
const RETRY_MS = 250

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Takes one Google account's lock, waiting a little for whoever holds it. Never throws. */
export async function lockGoogleAccount(providerAccountId: string): Promise<RedisLock> {
  const args = {
    // Hashed: a key shows up in Redis's own tools and logs.
    key: `${KEY_PREFIX}${createHash('sha256').update(providerAccountId).digest('hex')}`,
    value: randomUUID(),
    ttlMs: GOOGLE_ACCOUNT_LOCK_TTL_MS,
    name: LOCK_NAME,
  }
  let lock = await acquireRedisLock(args)
  for (let waited = 0; lock.status === 'busy' && waited < GOOGLE_ACCOUNT_LOCK_WAIT_MS;) {
    await pause(RETRY_MS)
    waited += RETRY_MS
    lock = await acquireRedisLock(args)
  }
  return lock
}
