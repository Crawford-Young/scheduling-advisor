import { randomInt } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/db'
import { users } from '@/db/schema'
import { isUniqueViolation } from '@/lib/db-errors'
import {
  DEFAULT_USERNAME_SUFFIX_MAX,
  DEFAULT_USERNAME_SUFFIX_MIN,
  defaultUsernameBase,
  defaultUsernameCandidate,
} from '@/lib/default-username'
import { logger } from '@/lib/logger'
import { reportError, reportMessage } from '@/lib/report-error'

// Plain server module, NOT 'use server': these take a userId, so they must
// never become client-callable. Callers pass an id from the session or from
// the sign-in engine (src/server/auth/sign-in-steps.ts), never from request input.

const MAX_ATTEMPTS = 5

export function randomUsernameSuffix(): number {
  return randomInt(DEFAULT_USERNAME_SUFFIX_MIN, DEFAULT_USERNAME_SUFFIX_MAX + 1)
}

/**
 * Gives a user with no username a generated one (`maya_4821`). Writes ONLY the
 * username, never `lastUsernameChangeAt`, so the user's first `setUsername`
 * change stays free. The UPDATE only matches a row whose username is still
 * null, so it never overwrites a name the user picked. The unique index is the
 * uniqueness check: a taken name retries with a new number. Never throws (it
 * runs on the sign-in and layout paths); returns the name written, or null.
 */
export async function assignDefaultUsername(
  userId: string,
  name: string | null,
  nextSuffix: () => number = randomUsernameSuffix,
): Promise<string | null> {
  const base = defaultUsernameBase(name)

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const candidate = defaultUsernameCandidate(base, nextSuffix())
    try {
      const [row] = await db
        .update(users)
        .set({ username: candidate })
        .where(and(eq(users.id, userId), isNull(users.username)))
        .returning({ username: users.username })
      if (!row) return null
      logger.info({ userId, username: row.username }, 'Default username assigned')
      return row.username
    } catch (error) {
      if (isUniqueViolation(error)) continue
      reportError(error)
      return null
    }
  }

  reportMessage(`Could not assign a default username after ${MAX_ATTEMPTS} attempts`)
  return null
}

/**
 * The user's username, assigning a generated one first when it is null (the
 * lazy path for users created before cybond-specs#15).
 */
export async function ensureDefaultUsername(userId: string): Promise<string | null> {
  const user = await db.query.users.findFirst({
    columns: { username: true, name: true },
    where: eq(users.id, userId),
  })
  if (!user) return null
  return user.username ?? (await assignDefaultUsername(userId, user.name))
}
