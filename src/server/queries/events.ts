import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { and, asc, desc, eq, isNull } from 'drizzle-orm'

export type EventRowDb = (typeof events)['$inferSelect']

export async function getUserEvents(): Promise<EventRowDb[]> {
  const session = await auth()
  if (!session?.user?.id) return []
  return db
    .select()
    .from(events)
    .where(eq(events.userId, session.user.id))
    .orderBy(desc(events.createdAt))
}

/**
 * One-off events for the user — untracked AND not from a series
 * (`tracked = false AND seriesId IS NULL`), earliest first, including past
 * events. A series' occurrences belong to the "Repeating events" (or Habits)
 * section, and a tracked standalone event is a habit, so neither renders here.
 */
export async function getStandaloneEvents(): Promise<EventRowDb[]> {
  const session = await auth()
  if (!session?.user?.id) return []
  return db
    .select()
    .from(events)
    .where(
      and(eq(events.userId, session.user.id), eq(events.tracked, false), isNull(events.seriesId)),
    )
    .orderBy(asc(events.startAt))
}
