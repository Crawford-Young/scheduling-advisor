import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, dayRatings, events } from '@/db/schema'
import { reportMessage } from '@/lib/report-error'
import { checkInResultsSchema } from '@/lib/schemas/session-plan'
import {
  MAX_DAY_EVENTS,
  formatDayLabel,
  toReflectionEvent,
  zonedDayBounds,
  type DayReflection,
  type StoredCheckIn,
} from '@/lib/day-check-in'
import { isDayRating, type DayRating } from '@/lib/day-rating'
import { localDateKey } from '@/lib/check-in-prompt'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { readsOn24hClock } from '@/server/core/read-rows'

// Plain module, not `'use server'`: called from server components only, never
// client-reachable. Owner-only: identity comes from `auth()`, and both reads
// bind the session user.

/** The session user's rating for one local date; an out-of-range row reads as none. */
async function readDayRating(userId: string, date: string): Promise<DayRating | null> {
  const [row] = await db
    .select({ rating: dayRatings.rating })
    .from(dayRatings)
    .where(and(eq(dayRatings.userId, userId), eq(dayRatings.date, date)))
  if (row === undefined) return null
  if (isDayRating(row.rating)) return row.rating
  reportMessage(`Invalid day rating on ${date}`)
  return null
}

/** What a caller already resolved: the `auth()` user, the `tz` cookie's zone and the clock. */
export interface DayViewer {
  readonly userId: string
  readonly timeZone: string
  readonly use24h: boolean
}

async function resolveViewer(): Promise<DayViewer | null> {
  const session = await auth()
  if (!session?.user?.id) return null
  const userId = session.user.id
  const [timeZone, use24h] = await Promise.all([getViewerTimeZone(), readsOn24hClock(userId)])
  return { userId, timeZone, use24h }
}

/**
 * The session user's day in their own zone (the `tz` cookie): their tracked
 * events starting in it (#798), oldest first, capped at `MAX_DAY_EVENTS`, each with what its
 * check-in says, plus the local date (`YYYY-MM-DD`) and its private rating.
 * Null when signed out. A caller that has already resolved the session user,
 * the zone and the clock (the calendar page) passes them as `viewer`, so no
 * lookup runs twice; without it they resolve here.
 */
export async function getDayReflection(viewer?: DayViewer): Promise<DayReflection | null> {
  const resolved = viewer ?? (await resolveViewer())
  if (resolved === null) return null
  const { userId, timeZone, use24h } = resolved
  const now = new Date()
  const { start, end } = zonedDayBounds(now, timeZone)

  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      allDay: events.allDay,
    })
    .from(events)
    // Only a tracked event asks "did you do it?" (#798).
    .where(
      and(
        eq(events.userId, userId),
        eq(events.tracked, true),
        gte(events.startAt, start),
        lt(events.startAt, end),
      ),
    )
    .orderBy(asc(events.startAt), asc(events.id))
    .limit(MAX_DAY_EVENTS)

  const stored = new Map<string, StoredCheckIn>()
  if (rows.length > 0) {
    const checkInRows = await db
      .select({ eventId: checkIns.eventId, routeId: checkIns.routeId, results: checkIns.results })
      .from(checkIns)
      .where(
        and(
          eq(checkIns.userId, userId),
          inArray(
            checkIns.eventId,
            rows.map((r) => r.id),
          ),
        ),
      )
    for (const row of checkInRows) {
      const parsed = checkInResultsSchema.safeParse(row.results)
      if (!parsed.success) reportMessage(`Invalid check-in results on event ${row.eventId}`)
      stored.set(row.eventId!, {
        routeId: row.routeId,
        results: parsed.success ? parsed.data : null,
      })
    }
  }

  const date = localDateKey(now, timeZone)
  return {
    dayLabel: formatDayLabel(now, timeZone),
    date,
    rating: await readDayRating(userId, date),
    events: rows.map((row) =>
      toReflectionEvent(
        // The range filter excludes a null start in SQL.
        { id: row.id, title: row.title, startAt: row.startAt!, allDay: row.allDay },
        stored.get(row.id) ?? null,
        timeZone,
        use24h,
      ),
    ),
  }
}
