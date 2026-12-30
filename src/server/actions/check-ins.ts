'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { readCheckInTimes, restampCheckInEntries } from '@/server/check-in-entry-days'
import { currentSeriesId, lockSeriesOfEvents } from '@/server/check-in-writes'
import { progressUpcomingSessions, type RouteResults } from '@/server/session-progression'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import { checkInResultsSchema, sessionRouteSchema } from '@/lib/schemas/session-plan'
import { resolveRoute, resultsMismatch, sessionStatus } from '@/lib/session-results'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside the function; the client supplies the event id,
// the route and the results, and the event read re-binds the session user, so
// a caller can never check in on someone else's event. No AI call on this path.

const saveCheckInSchema = z.strictObject({
  eventId: z.guid(),
  routeId: sessionRouteSchema.shape.id.optional(),
  results: checkInResultsSchema,
})

const SAVE_FAILED = 'Failed to save check-in'

interface CheckInSaved {
  readonly data: { readonly savedAt: string }
}
interface Failure {
  readonly error: unknown
}
type SaveCheckInResult = CheckInSaved | Failure

/** What the session's check-in holds now, on whichever route; null when there is none to read. */
async function readPrevious(userId: string, eventId: string): Promise<RouteResults | null> {
  const [previous] = await db
    .select({ routeId: checkIns.routeId, results: checkIns.results })
    .from(checkIns)
    .where(and(eq(checkIns.eventId, eventId), eq(checkIns.userId, userId)))
    .limit(1)
  const results = checkInResultsSchema.safeParse(previous?.results).data
  return previous && results ? { routeId: previous.routeId, results } : null
}

/**
 * Saves the caller's check-in for one of their own sessions: one row per event,
 * a later save updates it (createdAt kept). The event's start time, and the
 * series it is in when the row is written, are copied onto the row so the weekly
 * measure survives the event's deletion.
 * The event becomes `completed` when any item was done or partly done, and
 * `pending` when every item was skipped.
 */
export async function saveCheckIn(input: unknown): Promise<SaveCheckInResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  const limit = await checkRateLimit(userId)
  if (limit === 'limited') return { error: 'Too many requests' }

  const parsed = saveCheckInSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { eventId, results } = parsed.data

  const [event] = await db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      startAt: events.startAt,
      details: events.details,
    })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(1)
  if (event === undefined) return { error: 'Event not found' }
  // occurred_at is NOT NULL and keys the weekly measure: an untimed event has no week.
  if (event.startAt === null) return { error: 'This session has no time' }

  const plan = resolveExerciseBlock(event.details)?.plan ?? null
  if (plan === null) return { error: 'This session has no plan' }
  const route = resolveRoute(plan, parsed.data.routeId)
  if (typeof route === 'string') return { error: route }
  const mismatch = resultsMismatch(route, results)
  if (mismatch !== null) return { error: mismatch }

  const now = new Date()
  const status = sessionStatus(results)
  const fields = {
    routeId: route.id,
    occurredAt: event.startAt,
    results,
  }

  // The check-in's time before this save: its goal values follow only a moved session.
  const before = await readCheckInTimes(userId, [eventId])
  // Both reads and writes of the progression are extra to the save: a failure is logged only.
  const { seriesId } = event
  const logProgressionFailure = (error: unknown): void =>
    logger.error(
      { userId, eventId, seriesId, errorName: errorName(unwrapQueryError(error)) },
      'saveCheckIn: progression failed',
    )
  let canProgress = seriesId !== null
  let previous: RouteResults | null = null
  if (canProgress) {
    try {
      previous = await readPrevious(userId, eventId)
    } catch (error) {
      logProgressionFailure(error)
      // Without it a re-save looks like a first save, which could undo a person's edit.
      canProgress = false
    }
  }
  let failed = false
  try {
    // The series is locked before the insert locks the event: Undo's order.
    const [, written] = await db.batch([
      lockSeriesOfEvents(userId, [eventId]),
      db
        .insert(checkIns)
        .values({
          userId,
          eventId,
          seriesId: currentSeriesId(userId, eventId),
          ...fields,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: checkIns.eventId,
          set: { seriesId: sql.raw('excluded.series_id'), ...fields, updatedAt: now },
          // Belt and braces: the event read already proved ownership.
          setWhere: eq(checkIns.userId, userId),
        })
        .returning({ id: checkIns.id }),
    ])
    if (written.length === 0) return { error: SAVE_FAILED }

    await db
      .update(events)
      .set({ status, updatedAt: now })
      .where(and(eq(events.id, eventId), eq(events.userId, userId)))
  } catch (error) {
    logger.error(
      { userId, eventId, errorName: errorName(unwrapQueryError(error)) },
      'saveCheckIn failed',
    )
    failed = true
  }

  // After any attempted write: the check-in may hold the new start even when a later step failed.
  await restampCheckInEntries(userId, before)
  if (failed) return { error: SAVE_FAILED }
  if (canProgress) {
    try {
      await progressUpcomingSessions({
        userId,
        eventId,
        seriesId,
        startAt: event.startAt,
        details: event.details,
        routeId: route.id,
        results,
        previous,
        now,
      })
    } catch (error) {
      logProgressionFailure(error)
    }
  }
  revalidatePath(`/sessions/${eventId}`)
  revalidatePath('/events')
  revalidatePath('/calendar')
  return { data: { savedAt: now.toISOString() } }
}
