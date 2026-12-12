import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs } from '@/db/schema'
import { eq } from 'drizzle-orm'

/** The user's prefs row, or null. Plain module: the caller vouches for `userId`. */
export async function getCalendarPrefsForUser(userId: string) {
  const [prefs] = await db.select().from(calendarPrefs).where(eq(calendarPrefs.userId, userId))
  return prefs ?? null
}

export async function getCalendarPrefs() {
  const session = await auth()
  if (!session?.user?.id) return null
  return getCalendarPrefsForUser(session.user.id)
}
