import { errorName } from '@/lib/log-error'
import type { RateLimiter } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import { withDeadline } from '@/lib/with-deadline'

// When someone was last active, for the reminder sender's gate
// (src/server/cron/reminder-gate.ts). Noted by the rate limiters every request
// that can write a reminder passes first (src/lib/redis.ts), so the note lands
// before the write does. The two writes a page read starts, the series sweep
// (src/server/actions/event-generation.ts) and the stale Google sync
// (src/server/google-import/runs.ts), pass no limiter and note it themselves.
// One time for the whole site: never who, or what.
// Accepted limit: when Redis fails at the very moment of a write, that write is
// not noted, and its reminder can stay hidden until the marker runs out.

/** Redis key of the last activity, in epoch milliseconds. */
export const REMINDER_ACTIVITY_KEY = 'reminders:activity'
/** One server instance stores the time at most this often. */
export const ACTIVITY_NOTE_INTERVAL_MS = 60_000
/** Outlives the gate's marker, which is what the time is compared with. */
export const ACTIVITY_TTL_MS = 60 * 60_000
/** A stuck Redis holds a request no longer than the limiter's own timeout. */
export const ACTIVITY_NOTE_TIMEOUT_MS = 5000

interface ActivityStore {
  set(key: string, value: number, options: { px: number }): Promise<unknown>
}

/** Notes "active now". Never throws: a failure is reported and tried again on the next call. */
export function createActivityNoter(store: ActivityStore): () => Promise<void> {
  let notedAt = Number.NEGATIVE_INFINITY
  return async () => {
    const now = Date.now()
    if (now - notedAt < ACTIVITY_NOTE_INTERVAL_MS) return
    try {
      await withDeadline(
        store.set(REMINDER_ACTIVITY_KEY, now, { px: ACTIVITY_TTL_MS }),
        ACTIVITY_NOTE_TIMEOUT_MS,
        'Redis timed out',
      )
      notedAt = now
    } catch (error) {
      // An Upstash error's text can carry the command: name only.
      reportError(new Error(`Noting reminder activity failed (${errorName(error)})`))
    }
  }
}

/** A limiter whose count for one identifier can be cleared, as an account deletion does. */
export interface ResettableLimiter extends RateLimiter {
  resetUsedTokens(identifier: string): Promise<void>
}

/** `limiter`, noting activity alongside each check, so no request waits on a second round trip. */
export function notingActivity(
  limiter: ResettableLimiter,
  note: () => Promise<void>,
): ResettableLimiter {
  return {
    async limit(identifier) {
      const [answer] = await Promise.all([limiter.limit(identifier), note()])
      return answer
    },
    resetUsedTokens: (identifier) => limiter.resetUsedTokens(identifier),
  }
}
