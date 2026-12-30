import { isDeepStrictEqual } from 'node:util'
import { revalidatePath } from 'next/cache'
import { and, eq, isNotNull, lt, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { checkIns, events } from '@/db/schema'
import {
  MAX_MINUTES_AHEAD,
  type ApiErrorCode,
  type SaveCheckInRequest,
  type SaveCheckInResponse,
} from '@/lib/api-v1/contract'
import { wholeEventResults } from '@/lib/day-check-in'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { checkInResultsSchema, type CheckInResults } from '@/lib/schemas/session-plan'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import { resolveRoute, resultsMismatch, sessionStatus } from '@/lib/session-results'
import { restampCheckInEntries } from '@/server/check-in-entry-days'
import { lockEvents, lockSeriesOfEvents } from '@/server/check-in-writes'
import { toApiCheckIn, unreadableCheckIn } from '@/server/core/app-check-in-shape'
import { SINGLE_ROW_LIMIT, storedTimeZone } from '@/server/core/read-rows'
import { progressUpcomingSessions, type RouteResults } from '@/server/session-progression'

// The phone app's check-in save (cybond-specs#67, docs/agents/api-v1.md). A
// PLAIN module, never 'use server' and never client-reachable: it takes the
// caller's `userId`, which the route read from the verified token row.
//
// The phone sends a check-in when it can, perhaps hours after the tap and
// perhaps twice, so this save differs from the web app's in one way: it stores
// the moment of the tap as `updated_at`, and writes only over a check-in that
// is older than that. The web app's saves store the moment they ran.

interface AppCheckInSaved {
  readonly data: SaveCheckInResponse
}
interface AppCheckInRefused {
  readonly refusal: ApiErrorCode
}
export type AppCheckInResult = AppCheckInSaved | AppCheckInRefused

const refusals = {
  notFound: { refusal: 'not_found' },
  noStartTime: { refusal: 'no_start_time' },
  planMismatch: { refusal: 'plan_mismatch' },
  sessionCheckInExists: { refusal: 'session_check_in_exists' },
  clockAhead: { refusal: 'clock_ahead' },
  serverError: { refusal: 'server_error' },
} as const satisfies Readonly<Record<string, AppCheckInRefused>>

/**
 * How often one save reads and decides. A write that finds the check-in
 * changed since the read, or its event gone, decides again on what is there
 * now; each time, another write got through, so this many in a row is a fault,
 * not a queue.
 */
const MAX_TRIES = 3

const MS_PER_MINUTE = 60_000
/**
 * The most a tap may be ahead of this server's clock and count as now. One from
 * a phone whose clock is further ahead has no moment to go by, so it is refused.
 */
const MAX_AHEAD_MS = MAX_MINUTES_AHEAD * MS_PER_MINUTE

interface StoredCheckIn {
  readonly id: string
  readonly routeId: string | null
  readonly results: unknown
  readonly occurredAt: Date
  readonly updatedAt: Date
}

interface ReadEvent {
  readonly id: string
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly details: readonly DetailBlock[]
  readonly status: 'pending' | 'completed'
}

/** The check-in to store, whichever kind it is. */
interface Answer {
  readonly routeId: string | null
  readonly results: CheckInResults
}

interface Tap {
  readonly userId: string
  readonly answer: Answer
  /** The moment of the tap, never after `now`. */
  readonly at: Date
  readonly now: Date
}

function answerOf(request: SaveCheckInRequest): Answer {
  return request.kind === 'session'
    ? { routeId: request.routeId, results: request.results }
    : { routeId: null, results: wholeEventResults(request.answer, request.note ?? undefined) }
}

async function storedCheckIn(userId: string, eventId: string): Promise<StoredCheckIn | null> {
  const [row] = await db
    .select({
      id: checkIns.id,
      routeId: checkIns.routeId,
      results: checkIns.results,
      occurredAt: checkIns.occurredAt,
      updatedAt: checkIns.updatedAt,
    })
    .from(checkIns)
    .where(and(eq(checkIns.userId, userId), eq(checkIns.eventId, eventId)))
    .limit(SINGLE_ROW_LIMIT)
  return row ?? null
}

/** What a stored check-in answers, or null when its results no longer read. */
function readAnswer(stored: StoredCheckIn): RouteResults | null {
  const results = checkInResultsSchema.safeParse(stored.results).data
  return results === undefined ? null : { routeId: stored.routeId, results }
}

/**
 * The outcome a stored check-in already decides, or null when the tap goes on
 * to the write. One tapped after the stored moment goes on even when it says
 * the same: its moment counts against other taps, and the event may have been
 * marked not done in between, which leaves its check-in as it was.
 */
function decidedBy(
  stored: StoredCheckIn,
  { answer, at }: Tap,
  { status }: ReadEvent,
): AppCheckInResult | null {
  if (stored.updatedAt >= at) {
    const outcome = isDeepStrictEqual(readAnswer(stored), answer) ? 'unchanged' : 'kept_newer'
    // One that no longer reads is answered too: a fault would have the phone send this tap forever.
    const checkIn = toApiCheckIn(stored) ?? unreadableCheckIn(stored, status)
    return { data: { outcome, checkIn } }
  }
  // As on the web: a yes or no never replaces a session checked in item by item.
  return answer.routeId === null && stored.routeId !== null ? refusals.sessionCheckInExists : null
}

/** Whether a session answer fits the plan the event holds now; a yes or no needs none. */
function fitsPlan(details: readonly DetailBlock[], { routeId, results }: Answer): boolean {
  if (routeId === null) return true
  const plan = resolveExerciseBlock(details)?.plan
  if (!plan) return false
  const route = resolveRoute(plan, routeId)
  return typeof route !== 'string' && resultsMismatch(route, results) === null
}

/**
 * The rule of this save, inside the write itself, since neon-http has no
 * transaction to hold a read and a write together: the check-in is still the
 * one the decision was made on (none, when there was none), and older than the
 * tap. Of two saves at once the later one waits for the row, finds it changed
 * and writes nothing.
 */
function stillDecided(stored: StoredCheckIn | null, { userId, at }: Tap): SQL | undefined {
  if (stored === null) return sql`false`
  return and(
    eq(checkIns.userId, userId),
    lt(checkIns.updatedAt, at),
    sql`${checkIns.routeId} is not distinct from ${stored.routeId}`,
    sql`${checkIns.results} = ${JSON.stringify(stored.results)}::jsonb`,
  )
}

/**
 * Writes the check-in and, in the same statement, its event's status. Answers
 * the start the check-in was stored with, or null when nothing was written: the
 * check-in changed since it was read, or the event is gone or lost its time.
 * Its start and series come from the event's row inside the write, so an event
 * moved since the read is checked in where it is now. The locks come first, in
 * the order every check-in's write takes them (src/server/check-in-writes.ts).
 */
async function writeCheckIn(
  tap: Tap,
  eventId: string,
  stored: StoredCheckIn | null,
): Promise<Date | null> {
  const { userId, at, now, answer } = tap
  const moment = sql<Date>`${sql.param(at, checkIns.updatedAt)}::timestamptz`
  const written = db.$with('written').as(
    db
      .insert(checkIns)
      .select((qb) =>
        qb
          .select({
            // drizzle's insert ... select takes every column, in the table's order.
            id: sql<string>`gen_random_uuid()`.as('id'),
            userId: events.userId,
            eventId: events.id,
            seriesId: events.seriesId,
            routeId: sql<string | null>`${answer.routeId}::text`.as('route_id'),
            occurredAt: sql<Date>`${events.startAt}`.as('occurred_at'),
            results: sql<CheckInResults>`${JSON.stringify(answer.results)}::jsonb`.as('results'),
            createdAt: moment.as('created_at'),
            updatedAt: moment.as('updated_at'),
          })
          .from(events)
          .where(and(eq(events.id, eventId), eq(events.userId, userId), isNotNull(events.startAt))),
      )
      .onConflictDoUpdate({
        target: checkIns.eventId,
        set: {
          ...answer,
          seriesId: sql.raw('excluded.series_id'),
          occurredAt: sql.raw('excluded.occurred_at'),
          updatedAt: at,
        },
        setWhere: stillDecided(stored, tap),
      })
      .returning({ eventId: checkIns.eventId, startAt: checkIns.occurredAt }),
  )
  const [, , rows] = await db.batch([
    lockSeriesOfEvents(userId, [eventId]),
    lockEvents(userId, [eventId], 'no key update'),
    db
      .with(written)
      .update(events)
      .set({ status: sessionStatus(answer.results), updatedAt: now })
      .from(written)
      .where(and(eq(events.id, written.eventId), eq(events.userId, userId)))
      .returning({ startAt: written.startAt }),
  ])
  return rows[0]?.startAt ?? null
}

/** Moves the plan of the series to what a session check-in earned. Extra to the save: never throws. */
async function progress(
  { userId, answer: { routeId, results }, now }: Tap,
  event: ReadEvent,
  startAt: Date,
  stored: StoredCheckIn | null,
): Promise<void> {
  if (routeId === null) return
  const { id: eventId, seriesId, details } = event
  const previous = stored === null ? null : readAnswer(stored)
  try {
    await progressUpcomingSessions({
      userId,
      eventId,
      seriesId,
      startAt,
      details,
      routeId,
      results,
      previous,
      now,
    })
  } catch (error) {
    logger.error(
      { userId, eventId, errorName: errorName(unwrapQueryError(error)) },
      'saveAppCheckIn: progression failed',
    )
  }
}

/** Reads, decides and writes once; null when the check-in or its event changed in between. */
async function saveOnce(tap: Tap, eventId: string): Promise<AppCheckInResult | null> {
  const { userId, answer, at, now } = tap
  const [event] = await db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      startAt: events.startAt,
      details: events.details,
      status: events.status,
    })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(SINGLE_ROW_LIMIT)
  if (event === undefined) return refusals.notFound

  // Before the plan is asked: a check-in already stored stays an answer when the plan has changed.
  const stored = await storedCheckIn(userId, eventId)
  const decided = stored === null ? null : decidedBy(stored, tap, event)
  if (decided !== null) return decided
  // occurred_at is NOT NULL and keys the weekly measure: an untimed event has no week.
  if (event.startAt === null) return refusals.noStartTime
  if (!fitsPlan(event.details, answer)) return refusals.planMismatch

  let startAt: Date | null
  try {
    startAt = await writeCheckIn(tap, eventId, stored)
  } finally {
    // After any attempted write, a failed one too: its answer may be lost after it was stored.
    if (stored !== null) {
      await restampCheckInEntries(userId, [stored], now, () => storedTimeZone(userId))
    }
  }
  if (startAt === null) return null
  await progress(tap, event, startAt, stored)
  revalidatePath(`/sessions/${eventId}`)
  revalidatePath('/check-in')
  revalidatePath('/calendar')
  revalidatePath('/events')
  const id = stored?.id ?? eventId
  return {
    data: { outcome: 'saved', checkIn: toApiCheckIn({ id, ...answer, updatedAt: at })! },
  }
}

/**
 * Saves `userId`'s check-in on one of their events, as the phone app sends it.
 * Safe to send twice: one tapped no later than the stored check-in's own moment
 * writes nothing, whether it says the same (`unchanged`) or not (`kept_newer`).
 * Only a save that wrote goes on to the plan of upcoming sessions. The same
 * content tapped again later does write, and moves that plan no second time: to
 * the progression it is a check-in saved over itself. One tapped too far in the
 * future is refused before anything is read. Never throws.
 */
export async function saveAppCheckInFor(
  userId: string,
  eventId: string,
  request: SaveCheckInRequest,
): Promise<AppCheckInResult> {
  if (!z.guid().safeParse(eventId).success) return refusals.notFound
  const now = new Date()
  const tapped = new Date(request.checkedInAt)
  if (tapped.getTime() - now.getTime() > MAX_AHEAD_MS) return refusals.clockAhead
  const tap: Tap = { userId, answer: answerOf(request), at: tapped > now ? now : tapped, now }
  try {
    for (let tries = 0; tries < MAX_TRIES; tries += 1) {
      const result = await saveOnce(tap, eventId)
      if (result !== null) return result
    }
    throw new Error('The check-in kept changing')
  } catch (error) {
    // The name only: a driver error holds the statement and its bound values, a note included.
    logger.error(
      { userId, eventId, errorName: errorName(unwrapQueryError(error)) },
      'saveAppCheckIn failed',
    )
    return refusals.serverError
  }
}
