'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { readCheckInTimes, restampCheckInEntries } from '@/server/check-in-entry-days'
import { currentSeriesId, lockSeriesOfEvents } from '@/server/check-in-writes'
import { progressUpcomingSessions, type RouteResults } from '@/server/session-progression'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import {
  checkInResultsSchema,
  sessionRouteSchema,
  type CheckInActual,
  type CheckInResults,
  type Dose,
  type SessionPlan,
  type SessionRoute,
} from '@/lib/schemas/session-plan'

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

function resolveRoute(plan: SessionPlan, routeId: string | undefined): SessionRoute | string {
  if (routeId === undefined) {
    return plan.routes.length > 1 ? 'Choose a route' : plan.routes[0]!
  }
  return plan.routes.find((r) => r.id === routeId) ?? 'Unknown route'
}

// Per-side doses record left then right, so each set or hold has two values.
const PER_SIDE_FACTOR = 2

/** Values a sets or hold actual must hold: one per set or hold, two when per side. */
function expectedValueCount(count: number, perSide: boolean | undefined): number {
  return perSide === true ? count * PER_SIDE_FACTOR : count
}

/**
 * A sets or hold actual must record exactly one value per planned set or hold,
 * two when per side. `perSide` is the dose's own flag, or — for a circuit
 * part — the part's flag OR its circuit's, since a per-side circuit runs every
 * part on each side.
 */
function countMismatch(
  name: string,
  dose: Dose,
  actual: CheckInActual,
  perSide: boolean | undefined = dose.perSide,
): string | null {
  let expected: number
  let actualCount: number
  if (dose.kind === 'sets' && actual.kind === 'sets') {
    expected = expectedValueCount(dose.sets, perSide)
    actualCount = actual.reps.length
  } else if (dose.kind === 'hold' && actual.kind === 'hold') {
    expected = expectedValueCount(dose.holds, perSide)
    actualCount = actual.holdSec.length
  } else {
    return null
  }
  return actualCount === expected ? null : `${name} needs ${expected} values`
}

function actualMismatch(name: string, dose: Dose, actual: CheckInActual): string | null {
  if (actual.kind !== dose.kind) return `${name} is measured as ${dose.kind}`
  if (actual.kind !== 'circuit' || dose.kind !== 'circuit') {
    return countMismatch(name, dose, actual)
  }
  for (const { partId, actual: partActual } of actual.parts ?? []) {
    const part = dose.parts.find((p) => p.id === partId)
    if (part === undefined) return `Unknown part: ${partId}`
    if (partActual.kind !== part.dose.kind) return `${part.name} is measured as ${part.dose.kind}`
    const partPerSide = part.dose.perSide === true || dose.perSide === true
    const count = countMismatch(part.name, part.dose, partActual, partPerSide)
    if (count !== null) return count
  }
  return null
}

/** Every result must name an item on the route, in that item's own measure. */
function resultsMismatch(route: SessionRoute, results: CheckInResults): string | null {
  if (results.length === 0) return 'Nothing to check in'
  for (const result of results) {
    const item = route.items.find((i) => i.id === result.itemId)
    if (item === undefined) return `Unknown item: ${result.itemId}`
    if (result.actual !== undefined) {
      const mismatch = actualMismatch(item.name, item.dose, result.actual)
      if (mismatch !== null) return mismatch
    }
  }
  return null
}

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
  const status = results.some((r) => r.status !== 'skipped') ? 'completed' : 'pending'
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
    logger.error({ eventId, seriesId, error }, 'saveCheckIn: progression failed')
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
    logger.error({ error }, 'saveCheckIn failed')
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
