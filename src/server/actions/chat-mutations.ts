'use server'
import { createEventsFor, type CreateEventsResult } from '@/server/core/create-events'
import { sessionUserId } from '@/server/session-user'

/**
 * Insert N independent event rows in one call: the calendar's multi-event
 * creates (cybond-specs#19), which are the Add dialog's "Copy to other days" days and a
 * Shift+drag across days. Identity is derived from `auth()` (never a
 * parameter), then the shared core writes under that id: this is a
 * client-callable POST.
 */
export async function createEvents(input: unknown): Promise<CreateEventsResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return createEventsFor(userId, input)
}
