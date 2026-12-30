// Plain server module, NOT 'use server': it takes a userId, so it must never
// become client-callable. Callers pass the session user's id, with one exception:
// the shared goals of a profile (friend-goals.ts) pass the owner's, after the
// friendship check, and use the zone on the server only.
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { users } from '@/db/schema'
import { DEFAULT_USER_TIME_ZONE } from '@/lib/stored-time-zone'

/** The user's stored `users.timezone` as is; the default when the row is gone. */
export async function getStoredTimeZone(userId: string): Promise<string> {
  const [row] = await db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return row?.timezone ?? DEFAULT_USER_TIME_ZONE
}
