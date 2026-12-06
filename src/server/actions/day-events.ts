'use server'
import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { and, eq, gt, gte, lt, or } from 'drizzle-orm'
import type { DayEvent } from '@/components/chat/day-proposal-preview'
import { dayRangeSchema, type DayRange } from '@/lib/chat/day-range'
import { checkRateLimit } from '@/lib/rate-limit-guard'

/**
 * Returns the authenticated user's events OVERLAPPING the browser's local day
 * `[dayStart, dayEnd)` (cybond-specs#9): starting before the range ends and
 * ending after it starts, so an event that began the previous evening counts,
 * all-day events included. The browser sends the range because only it knows
 * the viewer's zone (`localDayRange`). An event with no end counts when it
 * starts inside the range. Unauthenticated, rate-limited or invalid input
 * yields an empty array so the preview degrades silently and never blocks
 * approval.
 */
export async function getEventsForDay(range: DayRange): Promise<readonly DayEvent[]> {
  const session = await auth()
  if (!session?.user?.id) return []

  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return []

  const parsed = dayRangeSchema.safeParse(range)
  if (!parsed.success) return []

  const dayStart = new Date(parsed.data.dayStart)
  const dayEnd = new Date(parsed.data.dayEnd)

  const rows = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.userId, session.user.id),
        lt(events.startAt, dayEnd),
        or(gt(events.endAt, dayStart), gte(events.startAt, dayStart)),
      ),
    )

  return rows
    .filter((row): row is typeof row & { startAt: Date } => row.startAt !== null)
    .map((row) => ({
      id: row.id,
      title: row.title,
      start: row.startAt.toISOString(),
      end: (row.endAt ?? row.startAt).toISOString(),
      fixed: row.fixed,
      allDay: row.allDay,
    }))
}
