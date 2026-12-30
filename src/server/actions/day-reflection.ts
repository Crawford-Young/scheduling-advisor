'use server'
import { auth } from '@/auth'
import { db } from '@/db'
import { conversations } from '@/db/schema'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { NO_TOKENS_ERROR, dailyCheckInTitle, saveDayCheckInChangesSchema } from '@/lib/day-check-in'
import { readCheckInTimes, restampCheckInEntries } from '@/server/check-in-entry-days'
import { saveDayCheckInChangesFor, type SaveDayCheckInResult } from '@/server/core/check-ins'
import { getTokenBalance } from '@/server/queries/tokens'
import { sessionUserId } from '@/server/session-user'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies event ids,
// answers and notes, and every read and write re-binds the session user, so a
// caller can never check in on, or start a chat as, someone else. No export
// takes a userId. The day check-in write itself lives in the userId-parameter
// core (src/server/core/check-ins.ts, docs/agents/mcp-core.md), which never
// overwrites a detailed session check-in (a row with a route).

const START_FAILED = 'Failed to start the chat'
// The chat route refuses a run below one credit; a reflection chat is one.
const MIN_REFLECTION_CREDITS = 1
const CONVERSATION_TTL_MS = 30 * 24 * 60 * 60 * 1000

interface ChatStarted {
  readonly data: { readonly id: string }
}
interface Refused {
  readonly error: string
}
type StartReflectionChatResult = ChatStarted | Refused

/**
 * Saves what the caller changed in their day check-in: an entry's unnamed
 * answer or note is kept as stored. A thin wrapper (cybond-specs#37): identity
 * from auth() through sessionUserId (which also runs the limiter, failing
 * open: saving your own day costs no AI), then the shared core.
 */
export async function saveDayCheckInChanges(input: unknown): Promise<SaveDayCheckInResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  // The check-ins' times before this save: their goal values follow only a moved session.
  const parsed = saveDayCheckInChangesSchema.safeParse(input)
  const eventIds = parsed.success ? parsed.data.entries.map((entry) => entry.eventId) : []
  const before = await readCheckInTimes(userId, eventIds)
  const result = await saveDayCheckInChangesFor(userId, input)
  // After any outcome: a failed save may have written some rows' new starts
  // first. The re-stamp moves only check-ins whose time changed.
  await restampCheckInEntries(userId, before)
  return result
}

/**
 * Opens the caller's reflection chat: a `check_in` conversation titled with
 * their own date. It leads to a model run, so it FAILS CLOSED: no token, an
 * unreadable balance or a down limiter all refuse.
 */
export async function startReflectionChat(): Promise<StartReflectionChatResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  let balance: number
  try {
    balance = await getTokenBalance(userId)
  } catch (error) {
    logger.error({ error }, 'startReflectionChat balance read failed')
    return { error: 'Could not check your tokens' }
  }
  if (balance < MIN_REFLECTION_CREDITS) return { error: NO_TOKENS_ERROR }

  const limit = await checkRateLimit(userId, { failClosed: true })
  if (limit === 'unavailable') return { error: UNAVAILABLE_MESSAGE }
  if (limit === 'limited') return { error: 'Too many requests' }

  const timeZone = await getViewerTimeZone()
  const now = new Date()
  try {
    const [row] = await db
      .insert(conversations)
      .values({
        userId,
        type: 'check_in',
        title: dailyCheckInTitle(now, timeZone),
        expiresAt: new Date(now.getTime() + CONVERSATION_TTL_MS),
      })
      .returning({ id: conversations.id })
    if (row === undefined) return { error: START_FAILED }
    return { data: { id: row.id } }
  } catch (error) {
    logger.error({ error }, 'startReflectionChat failed')
    return { error: START_FAILED }
  }
}
