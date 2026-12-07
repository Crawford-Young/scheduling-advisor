'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, conversations, events } from '@/db/schema'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import {
  NO_TOKENS_ERROR,
  SESSION_CHECK_IN_ERROR,
  dailyCheckInTitle,
  saveDayCheckInSchema,
  wholeEventResults,
} from '@/lib/day-check-in'
import { getTokenBalance } from '@/server/queries/tokens'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies event ids,
// answers and notes, and every read and write re-binds the session user, so a
// caller can never check in on, or start a chat as, someone else. A detailed
// session check-in (a row with a route) is never overwritten from here.

const SAVE_FAILED = 'Failed to save check-in'
const START_FAILED = 'Failed to start the chat'
// The chat route refuses a run below one credit; a reflection chat is one.
const MIN_REFLECTION_CREDITS = 1
const CONVERSATION_TTL_MS = 30 * 24 * 60 * 60 * 1000

type SaveDayCheckInResult = { data: { savedAt: string } } | { error: unknown }
type StartReflectionChatResult = { data: { id: string } } | { error: string }

async function updateStatus(
  userId: string,
  ids: readonly string[],
  status: 'completed' | 'pending',
  now: Date,
): Promise<void> {
  if (ids.length === 0) return
  await db
    .update(events)
    .set({ status, updatedAt: now })
    .where(and(eq(events.userId, userId), inArray(events.id, [...ids])))
}

/**
 * Saves "did / didn't" (and an optional note) for some of the caller's events,
 * one route-less whole-event `check_ins` row each. All or nothing on refusal:
 * an event that is missing, untimed, or answered by a session check-in refuses
 * the whole save. Every failure is `{ error }`, never a throw.
 */
export async function saveDayCheckIn(input: unknown): Promise<SaveDayCheckInResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  // Fails open: saving your own day costs no AI.
  const limit = await checkRateLimit(userId)
  if (limit === 'limited') return { error: 'Too many requests' }

  const parsed = saveDayCheckInSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { entries } = parsed.data
  const ids = entries.map((e) => e.eventId)
  const now = new Date()

  try {
    const rows = await db
      .select({ id: events.id, seriesId: events.seriesId, startAt: events.startAt })
      .from(events)
      .where(and(eq(events.userId, userId), inArray(events.id, ids)))
    const byId = new Map(rows.map((r) => [r.id, r]))
    if (ids.some((id) => !byId.has(id))) return { error: 'Event not found' }
    // occurred_at is NOT NULL and keys the weekly measure: an untimed event has no week.
    if (rows.some((r) => r.startAt === null)) return { error: 'This event has no time' }

    const sessionRows = await db
      .select({ eventId: checkIns.eventId })
      .from(checkIns)
      .where(
        and(
          eq(checkIns.userId, userId),
          inArray(checkIns.eventId, ids),
          isNotNull(checkIns.routeId),
        ),
      )
    if (sessionRows.length > 0) return { error: SESSION_CHECK_IN_ERROR }

    const written = await db
      .insert(checkIns)
      .values(
        entries.map((entry) => {
          const event = byId.get(entry.eventId)!
          return {
            userId,
            eventId: entry.eventId,
            seriesId: event.seriesId,
            routeId: null,
            occurredAt: event.startAt!,
            results: wholeEventResults(entry.answer, entry.note),
            createdAt: now,
            updatedAt: now,
          }
        }),
      )
      .onConflictDoUpdate({
        target: checkIns.eventId,
        set: {
          seriesId: sql.raw('excluded.series_id'),
          occurredAt: sql.raw('excluded.occurred_at'),
          results: sql.raw('excluded.results'),
          updatedAt: now,
        },
        // Only the caller's own day rows: a session check-in (with a route)
        // that landed after the read above is skipped, and the count catches it.
        setWhere: and(eq(checkIns.userId, userId), isNull(checkIns.routeId)),
      })
      .returning({ id: checkIns.id })
    if (written.length !== entries.length) return { error: SAVE_FAILED }

    // Same rule as saveCheckIn: did → completed, didn't → pending. neon-http has
    // no transactions; a re-save repairs a status update that failed here.
    const did = entries.filter((e) => e.answer === 'did').map((e) => e.eventId)
    const didnt = entries.filter((e) => e.answer === 'didnt').map((e) => e.eventId)
    await updateStatus(userId, did, 'completed', now)
    await updateStatus(userId, didnt, 'pending', now)
  } catch (error) {
    logger.error({ error }, 'saveDayCheckIn failed')
    return { error: SAVE_FAILED }
  }

  revalidatePath('/reflections')
  revalidatePath('/calendar')
  revalidatePath('/habits')
  return { data: { savedAt: now.toISOString() } }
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
