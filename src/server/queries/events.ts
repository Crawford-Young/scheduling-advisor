import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { desc, eq } from 'drizzle-orm'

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
