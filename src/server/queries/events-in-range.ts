import { and, eq, gt, gte, lt, or } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import type { DayEvent } from '@/components/chat/day-proposal-preview'
import type { DayRange } from '@/lib/chat/day-range'
import { EVENT_ROW_COLUMNS } from '@/server/row-columns'

/**
 * `userId`'s own events that overlap `range`, for the day and week lookups of
 * the chat's cards and the app's cards. A plain module: the caller has the id
 * from the session or the token, and keeps the range to a week at most.
 */
export async function readEventsInRange(
  userId: string,
  range: DayRange,
): Promise<readonly DayEvent[]> {
  const dayStart = new Date(range.dayStart)
  const dayEnd = new Date(range.dayEnd)

  const rows = await db
    .select(EVENT_ROW_COLUMNS)
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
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
