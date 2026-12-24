import { createHash, randomUUID } from 'node:crypto'
import { logger } from '@/lib/logger'
import { withDeadline } from '@/lib/with-deadline'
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
/**
 * How long a caller waits for Redis, to take the lock and again to free it. The
 * client has no limit of its own, and a person is waiting.
 */
export const GOOGLE_ACCOUNT_LOCK_DEADLINE_MS = 5_000
const RETRY_MS = 250

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** `work`, or `fallback()` when Redis takes too long over it. `work` never rejects. */
async function inTime<T>(work: Promise<T>, step: string, fallback: () => T): Promise<T> {
  try {
    return await withDeadline(work, GOOGLE_ACCOUNT_LOCK_DEADLINE_MS, 'Redis took too long')
  } catch {
    logger.warn({ step }, `${LOCK_NAME}: Redis took too long`)
    return fallback()
  }
}

/**
 * Takes one Google account's lock, waiting a little for whoever holds it. Never
 * throws, and never waits longer than the deadline, however Redis fails.
 */
export async function lockGoogleAccount(providerAccountId: string): Promise<RedisLock> {
  const args = {
    // Hashed: a key shows up in Redis's own tools and logs.
    key: `${KEY_PREFIX}${createHash('sha256').update(providerAccountId).digest('hex')}`,
    value: randomUUID(),
    ttlMs: GOOGLE_ACCOUNT_LOCK_TTL_MS,
    name: LOCK_NAME,
  }
  let known: RedisLock = { status: 'unavailable' }
  let gaveUp = false
  const take = async (): Promise<RedisLock> => {
    known = await acquireRedisLock(args)
    for (let waited = 0; isWorthAsking(known, waited, gaveUp); waited += RETRY_MS) {
      await pause(RETRY_MS)
      known = await acquireRedisLock(args)
    }
    // Nobody waits for it any more. If this does not run, the lock lapses.
    if (gaveUp && known.status === 'held') await known.release()
    return known
  }
  const lock = await inTime(take(), 'acquire', (): RedisLock => {
    gaveUp = true
    // One taken at the last moment is freed above, so it is not the caller's.
    return known.status === 'busy' ? known : { status: 'unavailable' }
  })
  if (lock.status !== 'held') return lock
  return { status: 'held', release: () => inTime(lock.release(), 'release', () => undefined) }
}

const isWorthAsking = ({ status }: RedisLock, waited: number, gaveUp: boolean): boolean =>
  status === 'busy' && waited < GOOGLE_ACCOUNT_LOCK_WAIT_MS && !gaveUp
