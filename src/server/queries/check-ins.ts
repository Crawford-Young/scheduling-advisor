import { z } from 'zod'
import { and, eq, gte, lt, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns } from '@/db/schema'
import { reportMessage } from '@/lib/report-error'
import { checkInResultsSchema } from '@/lib/schemas/session-plan'
import type { SavedCheckIn } from '@/lib/check-in-draft'

// Plain module, not `'use server'`: called from server components and server
// code only, never client-reachable.

const eventIdSchema = z.guid()

const MS_PER_DAY = 24 * 60 * 60 * 1000
const DAYS_PER_WEEK = 7
const MS_PER_WEEK = DAYS_PER_WEEK * MS_PER_DAY
// getUTCDay(): Sunday 0 … Saturday 6. ISO weeks start on Monday.
const MONDAY = 1
const ISO_DATE_LENGTH = 10
const MIN_WEEKS = 1
const MAX_WEEKS = 52

/**
 * The caller's saved check-in for one of their events, or null. Owner-scoped:
 * identity comes from `auth()`, and the row must match the event and the
 * session user. Stored results that no longer parse are reported and treated as
 * absent, so the page falls back to the plan.
 */
export async function getCheckInForEvent(eventId: string): Promise<SavedCheckIn | null> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return null

  const parsedId = eventIdSchema.safeParse(eventId)
  if (!parsedId.success) return null

  const [row] = await db
    .select({
      id: checkIns.id,
      routeId: checkIns.routeId,
      results: checkIns.results,
      updatedAt: checkIns.updatedAt,
    })
    .from(checkIns)
    .where(and(eq(checkIns.eventId, parsedId.data), eq(checkIns.userId, userId)))
    .limit(1)
  if (row === undefined) return null

  const results = checkInResultsSchema.safeParse(row.results)
  if (!results.success) {
    reportMessage(`Invalid check-in results on check-in ${row.id}`)
    return null
  }
  return {
    routeId: row.routeId,
    results: results.data,
    updatedAt: row.updatedAt.toISOString(),
  }
}

export interface WeeklyCheckInCount {
  /** Monday of the week, `YYYY-MM-DD`, in UTC. */
  readonly weekStart: string
  readonly count: number
}

/** Monday 00:00 UTC of the ISO week holding `date`. */
function isoWeekStartUtc(date: Date): Date {
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  const daysSinceMonday = (date.getUTCDay() - MONDAY + DAYS_PER_WEEK) % DAYS_PER_WEEK
  return new Date(midnight - daysSinceMonday * MS_PER_DAY)
}

/**
 * The week-4 measure, check-ins per person per week: one count per week for the
 * last `weeks` weeks (clamped to 1–52; NaN counts as 1), oldest first, zero-filled, ending with
 * the current week. Weeks are UTC ISO weeks (Monday 00:00 UTC), bucketed by the
 * session's own time (`occurred_at`), never by when the check-in was written.
 * Grouped in SQL. No UI reads it yet; it exists so the measure is recorded from
 * day one. The caller supplies `userId` — never expose this to a client.
 */
export async function getWeeklyCheckInCounts(
  userId: string,
  weeks: number,
  now: Date = new Date(),
): Promise<readonly WeeklyCheckInCount[]> {
  // NaN would survive min/max and yield an empty, unbounded window: one week instead.
  const whole = Number.isNaN(weeks) ? MIN_WEEKS : Math.trunc(weeks)
  const span = Math.min(MAX_WEEKS, Math.max(MIN_WEEKS, whole))
  const thisWeek = isoWeekStartUtc(now).getTime()
  const from = new Date(thisWeek - (span - 1) * MS_PER_WEEK)
  const to = new Date(thisWeek + MS_PER_WEEK)

  const weekStart = sql<string>`to_char(date_trunc('week', ${checkIns.occurredAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`
  const rows = await db
    .select({ weekStart, count: sql<number>`count(*)::int` })
    .from(checkIns)
    .where(
      and(eq(checkIns.userId, userId), gte(checkIns.occurredAt, from), lt(checkIns.occurredAt, to)),
    )
    .groupBy(weekStart)

  const byWeek = new Map(rows.map((row) => [row.weekStart, row.count]))
  // A UTC date key on purpose, matching the SQL's UTC bucket (not a local day).
  return Array.from({ length: span }, (_, i) => {
    const key = new Date(from.getTime() + i * MS_PER_WEEK).toISOString().slice(0, ISO_DATE_LENGTH)
    return { weekStart: key, count: byWeek.get(key) ?? 0 }
  })
}
