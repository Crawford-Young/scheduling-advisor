import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { users } from '@/db/schema'

// Whose account an app is about to be connected to, in the words of the consent
// page (docs/agents/mcp-oauth.md). A plain server-only module.

/**
 * What the person reads for themselves: their username as their profile writes
 * it with their email, which is what Google's account chooser goes by, or the
 * email alone while they have no username. Only read, never assigned here: a
 * name generated on this page would be one they have not seen. `userId` is the
 * auth() user's, and the answer goes to that person alone. Null when they are gone.
 */
export async function ownAccountName(userId: string): Promise<string | null> {
  const user = await db.query.users.findFirst({
    columns: { username: true, email: true },
    where: eq(users.id, userId),
  })
  if (!user) return null
  return user.username === null ? user.email : `@${user.username} (${user.email})`
}
