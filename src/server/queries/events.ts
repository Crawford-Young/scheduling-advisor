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
 * One-off events for the user — every event with no series (`seriesId IS
 * NULL`), tracked or not, earliest first, past included. A habit is a tracked
 * SERIES, so a tracked event with no series (e.g. kept after its series was
 * deleted) is an ordinary one-off and belongs here.
 */
export async function getStandaloneEvents(): Promise<EventRowDb[]> {
  const session = await auth()
  if (!session?.user?.id) return []
  return db
    .select()
    .from(events)
    .where(and(eq(events.userId, session.user.id), isNull(events.seriesId)))
    .orderBy(asc(events.startAt))
}
