import 'server-only'
import { z } from 'zod'
import { errorName } from '@/lib/log-error'
import { redis } from '@/lib/redis'
import { ACTIVITY_NOTE_INTERVAL_MS, REMINDER_ACTIVITY_KEY } from '@/lib/reminder-activity'
import { reportError } from '@/lib/report-error'
import { withDeadline } from '@/lib/with-deadline'

// Whether a run of the reminder sender has to read Postgres at all. A run that
// did leaves a marker in Redis: when the next reminder falls due, and when that
// was worked out. Until then a run may stop at Redis, unless someone was active
// since: every write that can bring a reminder forward notes that first
// (src/lib/reminder-activity.ts).

export const NEXT_DUE_KEY = 'reminders:next-due'
/** The longest a marker is believed, whatever it says. */
export const MARKER_TTL_MS = 30 * 60_000
export const GATE_TIMEOUT_MS = 5000

/** The longest any route that writes reminders runs: the chat route's 300 s. */
const LONGEST_WRITER_MS = 300_000
/**
 * Activity this long before a marker was worked out may still have had a write
 * in flight the marker did not see. The interval is added because an instance
 * notes activity only that often.
 */
export const ACTIVITY_SETTLE_MS = LONGEST_WRITER_MS + ACTIVITY_NOTE_INTERVAL_MS

const markerSchema = z.object({ dueAt: z.number(), computedAt: z.number() })
const activitySchema = z.number().nullable()

/** `query` Postgres, `skip` it, or Redis is `unavailable`: query, and leave Redis alone. */
export type GateAnswer = 'query' | 'skip' | 'unavailable'

function reportRedisFailure(action: string, error: unknown): void {
  // An Upstash error's text can carry the command: name only.
  reportError(new Error(`${action} the reminder marker failed (${errorName(error)})`))
}

/** Never throws. */
export async function readGate(now: Date): Promise<GateAnswer> {
  let values: readonly unknown[]
  try {
    values = await withDeadline(
      redis.mget<unknown[]>(NEXT_DUE_KEY, REMINDER_ACTIVITY_KEY),
      GATE_TIMEOUT_MS,
      'Redis timed out',
    )
  } catch (error) {
    reportRedisFailure('Reading', error)
    return 'unavailable'
  }
  const marker = markerSchema.safeParse(values[0])
  const activity = activitySchema.safeParse(values[1])
  if (!marker.success || !activity.success) return 'query'
  if (now.getTime() >= marker.data.dueAt) return 'query'
  const settledBefore = marker.data.computedAt - ACTIVITY_SETTLE_MS
  return activity.data !== null && activity.data > settledBefore ? 'query' : 'skip'
}

/**
 * Leaves the marker for the next runs. `computedAt` must be taken before the
 * read that found `nextDue`. Never throws: without a marker the next run reads.
 */
export async function writeNextDue(nextDue: Date | null, computedAt: Date): Promise<void> {
  const marker = {
    dueAt: nextDue?.getTime() ?? computedAt.getTime() + MARKER_TTL_MS,
    computedAt: computedAt.getTime(),
  }
  try {
    await withDeadline(
      redis.set(NEXT_DUE_KEY, marker, { px: MARKER_TTL_MS }),
      GATE_TIMEOUT_MS,
      'Redis timed out',
    )
  } catch (error) {
    reportRedisFailure('Writing', error)
  }
}
