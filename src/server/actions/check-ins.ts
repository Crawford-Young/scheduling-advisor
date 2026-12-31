'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, type SQL, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events } from '@/db/schema'
import { checkInChangesSchema, mergeCheckInResults } from '@/lib/check-in-merge'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { CHECK_IN_GONE_ERROR, CHECK_IN_SAVE_FAILED } from '@/lib/refusals'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { readCheckInTimes, restampCheckInEntries } from '@/server/check-in-entry-days'
import { currentSeriesId, lockSeriesOfEvents } from '@/server/check-in-writes'
import { progressUpcomingSessions, type RouteResults } from '@/server/session-progression'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import {
  type CheckInResults,
  checkInResultsSchema,
  sessionRouteSchema,
} from '@/lib/schemas/session-plan'
import { resolveRoute, resultsMismatch, sessionStatus } from '@/lib/session-results'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside the function; the client supplies the event id,
// the route and the results, and the event read re-binds the session user, so
// a caller can never check in on someone else's event. No AI call on this path.

const saveCheckInChangesSchema = z.strictObject({
  eventId: z.guid(),
  routeId: sessionRouteSchema.shape.id.optional(),
  /** The person chose this route on the page, over the one it opened on. */
  routeChanged: z.boolean(),
  /** What the page shows for each item. */
  results: checkInResultsSchema,
  /** The fields of those results the person changed; the others keep what is stored. */
  changed: checkInChangesSchema,
})
type CheckInChanges = z.infer<typeof saveCheckInChangesSchema>

/** A save overtaken by another works itself out again from what that one stored. */
const MAX_TRIES = 3

interface CheckInSaved {
  readonly data: {
    readonly savedAt: string
    /** The whole check-in as it is stored now, so the page can show it. */
    readonly results: CheckInResults
  }
}
interface Failure {
  readonly error: unknown
}
type SaveCheckInResult = CheckInSaved | Failure

/** A stored check-in as its columns hold it: the results may no longer read. */
interface StoredCheckIn {
  readonly routeId: string | null
  readonly results: unknown
}

async function storedCheckIn(userId: string, eventId: string): Promise<StoredCheckIn | null> {
  const [stored] = await db
    .select({ routeId: checkIns.routeId, results: checkIns.results })
    .from(checkIns)
    .where(and(eq(checkIns.eventId, eventId), eq(checkIns.userId, userId)))
    .limit(1)
  return stored ?? null
}

function holds(results: unknown): SQL {
  return sql`${checkIns.results} = ${JSON.stringify(results)}::jsonb`
}

/**
 * The write goes through only over the check-in it was worked out from. With
 * none read, one stored since stops it.
 */
function stillStored(userId: string, stored: StoredCheckIn | null): SQL | undefined {
  if (stored === null) return sql`false`
  return and(
    // Belt and braces: the event read already proved ownership.
    eq(checkIns.userId, userId),
    sql`${checkIns.routeId} is not distinct from ${stored.routeId}`,
    holds(stored.results),
  )
}

/** Reads, merges and writes once; null when another save changed the check-in in between. */
async function saveOnce(
  userId: string,
  { eventId, routeId, routeChanged, results: sent, changed }: CheckInChanges,
): Promise<SaveCheckInResult | null> {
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
  const route = resolveRoute(plan, routeId)
  if (typeof route === 'string') return { error: route }
  const mismatch = resultsMismatch(route, sent)
  if (mismatch !== null) return { error: mismatch }

  // The check-in's time before this save: its goal values follow only a moved session.
  const before = await readCheckInTimes(userId, [eventId])
  const stored = await storedCheckIn(userId, eventId)
  const storedRoute = stored?.routeId ?? null
  // Another page checked in on another route, and nobody chose this one over it.
  // A route the plan no longer has can't be chosen, so its check-in is replaced.
  const isOnOther = storedRoute !== route.id && plan.routes.some((r) => r.id === storedRoute)
  if (isOnOther && !routeChanged) {
    return { error: CHECK_IN_GONE_ERROR }
  }
  const storedResults = checkInResultsSchema.safeParse(stored?.results).data
  // The page shows a check-in with no route as the first one.
  const sameRoute = (storedRoute ?? plan.routes[0]!.id) === route.id
  const kept = sameRoute ? (storedResults ?? []) : []
  const results = mergeCheckInResults(route, sent, kept, changed)
  const previous: RouteResults | null = storedResults
    ? { routeId: storedRoute, results: storedResults }
    : null

  const now = new Date()
  const fields = { routeId: route.id, occurredAt: event.startAt, results }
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
          setWhere: stillStored(userId, stored),
        })
        .returning({ id: checkIns.id }),
    ])
    if (written.length === 0) return null

    await db
      .update(events)
      .set({ status: sessionStatus(results), updatedAt: now })
      .where(
        and(
          eq(events.id, eventId),
          eq(events.userId, userId),
          // A later save's results come with a status of their own.
          sql`exists (select 1 from ${checkIns} where ${checkIns.eventId} = ${eventId} and ${holds(results)})`,
        ),
      )
  } catch (error) {
    logger.error(
      { userId, eventId, errorName: errorName(unwrapQueryError(error)) },
      'saveCheckInChanges failed',
    )
    failed = true
  }

  // After any attempted write: the check-in may hold the new start even when a later step failed.
  await restampCheckInEntries(userId, before)
  if (failed) return { error: CHECK_IN_SAVE_FAILED }
  const { seriesId, startAt, details } = event
  if (seriesId !== null) {
    try {
      await progressUpcomingSessions({
        userId,
        eventId,
        seriesId,
        startAt,
        details,
        routeId: route.id,
        results,
        previous,
        now,
      })
    } catch (error) {
      // Extra to the save: a failure is logged only.
      logger.error(
        { userId, eventId, seriesId, errorName: errorName(unwrapQueryError(error)) },
        'saveCheckInChanges: progression failed',
      )
    }
  }
  revalidatePath(`/sessions/${eventId}`)
  revalidatePath('/events')
  revalidatePath('/calendar')
  return { data: { savedAt: now.toISOString(), results } }
}

/**
 * Saves the caller's check-in for one of their own sessions: one row per event,
 * a later save updates it (createdAt kept). The page names the fields the person
 * changed; every other field keeps what is stored, and the merged results are
 * what is written, returned and handed to the progression. A check-in stored on
 * another route is replaced only when the person chose this one. The event's
 * start time, and the series it is in when the row is written, are copied onto
 * the row so the weekly measure survives the event's deletion.
 * The event becomes `completed` when any item was done or partly done, and
 * `pending` when every item was skipped.
 */
export async function saveCheckInChanges(input: unknown): Promise<SaveCheckInResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id

  const limit = await checkRateLimit(userId)
  if (limit === 'limited') return { error: 'Too many requests' }

  const parsed = saveCheckInChangesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const saved = await saveOnce(userId, parsed.data)
    if (saved !== null) return saved
  }
  logger.error(
    { userId, eventId: parsed.data.eventId, errorName: 'Error' },
    'saveCheckInChanges failed: the check-in kept changing',
  )
  // Nothing was written.
  return { error: CHECK_IN_GONE_ERROR }
}
