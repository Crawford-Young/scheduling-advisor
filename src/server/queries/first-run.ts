import { eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, users } from '@/db/schema'
import { needsFirstRun } from '@/lib/first-run'
import { isRenameBlocked } from '@/lib/username-rename'

/** What step 1 of the first run starts from. */
export interface FirstRunProfile {
  readonly name: string | null
  readonly username: string | null
  /** The Google profile photo; shown, never uploaded. */
  readonly image: string | null
  /** Passed back unchanged by `updateProfile`, which writes name and bio together. */
  readonly bio: string | null
  /** False while the 14-day rename window is open (the generated name never starts it). */
  readonly canRename: boolean
}

/**
 * The session user's pending first run (cybond-specs#16), or null when there
 * is none: no session, finished or skipped (`users.first_run_done_at`), or any
 * event exists. One query: the marker and an `exists` over the user's events.
 */
export async function getPendingFirstRun(): Promise<FirstRunProfile | null> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return null
  return getPendingFirstRunForUser(userId)
}

/** `getPendingFirstRun` for a caller that already holds the session user's id. */
export async function getPendingFirstRunForUser(userId: string): Promise<FirstRunProfile | null> {
  const [row] = await db
    .select({
      name: users.name,
      username: users.username,
      image: users.image,
      bio: users.bio,
      lastUsernameChangeAt: users.lastUsernameChangeAt,
      firstRunDoneAt: users.firstRunDoneAt,
      // Bound to the session id, not correlated to users.id: drizzle renders a
      // column inside sql`` unqualified here, and "user_id" = "id" binds to events.id.
      hasEvents: sql<boolean>`exists (select 1 from ${events} where ${events.userId} = ${userId})`,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)

  if (!row || !needsFirstRun(row)) return null
  return {
    name: row.name,
    username: row.username,
    image: row.image,
    bio: row.bio,
    canRename: !isRenameBlocked({
      currentUsername: row.username,
      lastChangeAt: row.lastUsernameChangeAt,
      now: new Date(),
    }),
  }
}
