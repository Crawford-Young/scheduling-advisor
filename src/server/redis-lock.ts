import { redis } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { errorName } from '@/lib/log-error'

// A lock in Redis that lapses on its own. A plain server module (never 'use server').

// Compare-and-delete in one step: a lock that lapsed and was taken by a newer
// holder holds another value, so the older one's release leaves it alone.
const RELEASE_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`

interface HeldLock {
  readonly status: 'held'
  /** Never throws. */
  readonly release: () => Promise<void>
}

/** Someone else holds it. */
interface BusyLock {
  readonly status: 'busy'
}

/** Redis failed, so whether anyone holds it is unknown. */
interface UnavailableLock {
  readonly status: 'unavailable'
}

export type RedisLock = HeldLock | BusyLock | UnavailableLock

export interface RedisLockArgs {
  readonly key: string
  /** Unique to this holder. */
  readonly value: string
  /** How long an unreleased lock lasts. */
  readonly ttlMs: number
  /** What the log calls it. */
  readonly name: string
}

/** Takes a lock, or says why not. Never throws. */
export async function acquireRedisLock({
  key,
  value,
  ttlMs,
  name,
}: RedisLockArgs): Promise<RedisLock> {
  // An Upstash error can carry the command it failed on (the key and the
  // value): only the class name of what was thrown is logged.
  const logFailure = (error: unknown, step: 'acquire' | 'release'): void =>
    logger.error({ errorName: errorName(error) }, `${name}: ${step} failed`)
  const release = async (): Promise<void> => {
    try {
      await redis.eval(RELEASE_SCRIPT, [key], [value])
    } catch (error) {
      logFailure(error, 'release')
    }
  }
  try {
    const set = await redis.set(key, value, { nx: true, px: ttlMs })
    // #898: the client retries a request whose answer was lost, so a SET that
    // landed can answer null to its own retry. The key then holds this holder's
    // value, which nobody else can have written: the lock is this holder's.
    if (set !== 'OK' && (await redis.get<unknown>(key)) !== value) return { status: 'busy' }
  } catch (error) {
    logFailure(error, 'acquire')
    // #898: a SET that threw (or whose read-back did) may have landed. The key
    // is freed if it holds this holder's own value, so the next try meets no lock.
    await release()
    return { status: 'unavailable' }
  }
  return { status: 'held', release }
}
