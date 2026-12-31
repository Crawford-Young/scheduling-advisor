import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { desc, eq } from 'drizzle-orm'

export type EventRowDb = (typeof events)['$inferSelect']

export async function getUserEvents(): Promise<EventRowDb[]> {
  const session = await auth()
  if (!session?.user?.id) return []
  return getUserEventsFor(session.user.id)
}

/** The events of `userId`, whom the caller has authenticated, the newest made first. */
export async function getUserEventsFor(userId: string): Promise<EventRowDb[]> {
  return db.select().from(events).where(eq(events.userId, userId)).orderBy(desc(events.createdAt))
}
