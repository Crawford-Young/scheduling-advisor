import { auth } from '@/auth'
import { countOpenedSessionsFor, type OpenedCountResult } from '@/server/core/series-opened-count'

/**
 * How many upcoming sessions of one of the session user's series a save would
 * open when it shares them too (`countOpenedSessionsFor`, which validates the
 * input and binds the series to its owner). Plain module, never `'use server'`:
 * identity comes from `auth()` here, and the client reaches it only through
 * `GET /api/series/opened-count`. The answer is a number alone; the save
 * decides for itself.
 */
export async function countOpenedSessions(input: unknown): Promise<OpenedCountResult> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return { error: 'Unauthorized' }
  return countOpenedSessionsFor(userId, input)
}
