import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { EVENT_ROW_COLUMNS, type EventRow } from '@/server/row-columns'
import { desc, eq } from 'drizzle-orm'

export type EventRowDb = EventRow

export async function getUserEvents(): Promise<EventRowDb[]> {
  const session = await auth()
  if (!session?.user?.id) return []
  return getUserEventsFor(session.user.id)
}

/** The events of `userId`, whom the caller has authenticated, the newest made first. */
export async function getUserEventsFor(userId: string): Promise<EventRowDb[]> {
  return db
    .select(EVENT_ROW_COLUMNS)
    .from(events)
    .where(eq(events.userId, userId))
    .orderBy(desc(events.createdAt))
}
