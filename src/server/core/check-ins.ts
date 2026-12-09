import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, gte, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, checkIns, events } from '@/db/schema'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import {
  SESSION_CHECK_IN_ERROR,
  saveDayCheckInSchema,
  wholeEventResults,
  type SaveDayCheckInInput,
} from '@/lib/day-check-in'
import { RATING_EDIT_DAYS_BACK } from '@/lib/day-rating'

// The day check-in core (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable: the function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrapper in
// src/server/actions/day-reflection.ts). The strict parse, the session
// check-in guard and revalidation live here, so every caller shares one write
// path. tests/unit/server-core-boundary.test.ts enforces the boundary.

export type SaveDayCheckInResult = { data: { savedAt: string } } | { error: unknown }

const SAVE_FAILED = 'Failed to save check-in'
export const EVENT_NOT_FOUND = 'Event not found'
export const EVENT_HAS_NO_TIME = 'This event has no time'
/** What a caller held to the check-in window hears for an event outside it. Names no time. */
export const CHECK_IN_WINDOW_ERROR =
  'This event cannot be checked in from here. Ask the person to check in in the Cybond app.'
/**
 * What an unattended caller hears for a `didnt` on a fixed event that is not
 * tracked. It says the event is fixed, as the fixed refusal of a write does.
 */
export const FIXED_DIDNT_ERROR =
  'This event is fixed, so it cannot be marked as not done from here. Ask the person to do that in the Cybond app.'
/**
 * How long after an event ended a caller held to the window may still check
 * it in: the same reach back as a day rating.
 */
export const CHECK_IN_WINDOW_DAYS = RATING_EDIT_DAYS_BACK
const MS_PER_DAY = 24 * 60 * 60 * 1000

/** What a caller with no person at the screen (an MCP tool) asks of the check-in save. */
export interface CheckInOptions {
  /**
   * Hold the save to two rules, each checked before anything is written and
   * again in the status UPDATE's own WHERE (neon-http has no transactions, so
   * the read alone could be raced). Both are there because a `didnt` sets an
   * event back to `pending`, and the app's TTL sweep
   * (src/server/actions/event-ttl.ts) hard-deletes a pending event with
   * `tracked = false` once it ended before the person's cutoff, a fixed one
   * included.
   *
   * - The window (`CHECK_IN_WINDOW_ERROR`), for either answer: refuse an event
   *   that has not started, or that ended more than `CHECK_IN_WINDOW_DAYS`
   *   ago, or before the person's own TTL cutoff (`calendar_prefs.ttl_days`).
   * - The fixed rule (`FIXED_DIDNT_ERROR`), for a `didnt` only: refuse an
   *   event that is fixed and not tracked, whatever its status. Inside the
   *   window it is not old enough to be swept today, but once reopened it
   *   would be on a later day. A `did` is saved: it can only keep an event
   *   from the sweep.
   *
   * A third argument, never a key of `input`: no `'use server'` wrapper
   * passes it, so the app's save is exactly what it was.
   */
  readonly unattended?: boolean
}

/** The window at one instant: an event must have started by `now` and ended no earlier than `earliestEnd`. */
interface CheckInWindow {
  readonly now: Date
  readonly earliestEnd: Date
}

interface EventTimes {
  readonly startAt: Date | null
  readonly endAt: Date | null
}

interface EventFlags {
  readonly fixed: boolean
  readonly tracked: boolean
}

/** The window for `userId` at `now`: the shorter of their TTL and `CHECK_IN_WINDOW_DAYS`. */
async function checkInWindowFor(userId: string, now: Date): Promise<CheckInWindow> {
  const [prefs] = await db
    .select({ ttlDays: calendarPrefs.ttlDays })
    .from(calendarPrefs)
    .where(eq(calendarPrefs.userId, userId))
  const days = Math.min(prefs?.ttlDays ?? CHECK_IN_WINDOW_DAYS, CHECK_IN_WINDOW_DAYS)
  return { now, earliestEnd: new Date(now.getTime() - days * MS_PER_DAY) }
}

/** Whether a timed event is outside the window. One with no end is read by its start. */
function outsideWindow(event: EventTimes, window: CheckInWindow): boolean {
  const startAt = event.startAt!
  const end = event.endAt ?? startAt
  return startAt > window.now || end < window.earliestEnd
}

/** The same rule as `outsideWindow`, negated, as a condition inside the status UPDATE. */
function insideWindow(window: CheckInWindow): SQL | undefined {
  return and(
    lte(events.startAt, window.now),
    or(
      gte(events.endAt, window.earliestEnd),
      and(isNull(events.endAt), gte(events.startAt, window.earliestEnd)),
    ),
  )
}

/**
 * Whether the TTL sweep could delete this fixed event once it is pending. The
 * sweep's own test is the event's `tracked = false`; its end time is left out
 * here because the person can add one later.
 */
function fixedAndSweepable(event: EventFlags): boolean {
  return event.fixed && !event.tracked
}

/** The same rule as `fixedAndSweepable`, negated, as a condition inside a `didnt`'s UPDATE. */
function notFixedAndSweepable(): SQL | undefined {
  return or(eq(events.fixed, false), eq(events.tracked, true))
}

/**
 * Sets the status of `ids`. With a window the UPDATE is conditional on it,
 * and on the fixed rule when it sets `pending`, and answers whether every row
 * was written; without one it always answers true.
 */
async function updateStatus(
  userId: string,
  ids: readonly string[],
  status: 'completed' | 'pending',
  now: Date,
  window: CheckInWindow | null,
): Promise<boolean> {
  if (ids.length === 0) return true
  const write = db.update(events).set({ status, updatedAt: now })
  const owner = eq(events.userId, userId)
  const named = inArray(events.id, [...ids])
  if (window === null) {
    await write.where(and(owner, named))
    return true
  }
  const reopens = status === 'pending' ? [notFixedAndSweepable()] : []
  const written = await write
    .where(and(owner, named, insideWindow(window), ...reopens))
    .returning({ id: events.id })
  return written.length === ids.length
}

interface CheckedInEvent {
  readonly seriesId: string | null
  readonly startAt: Date | null
}

/**
 * Upserts one route-less `check_ins` row per entry and answers whether every
 * one was written. Each entry's event must be in `byId`, with a start time.
 */
async function saveAnswers(
  userId: string,
  entries: SaveDayCheckInInput['entries'],
  byId: ReadonlyMap<string, CheckedInEvent>,
  now: Date,
): Promise<boolean> {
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
      // that landed after the caller's read is skipped, and the count catches it.
      setWhere: and(eq(checkIns.userId, userId), isNull(checkIns.routeId)),
    })
    .returning({ id: checkIns.id })
  return written.length === entries.length
}

function revalidateCheckIns(): void {
  revalidatePath('/reflections')
  revalidatePath('/calendar')
  revalidatePath('/events')
}

/**
 * Saves "did / didn't" (and an optional note) for some of `userId`'s events,
 * one route-less whole-event `check_ins` row each. All or nothing on refusal:
 * an event that is missing (or someone else's), untimed, or answered by a
 * session check-in refuses the whole save. Every failure is `{ error }`, never
 * a throw. With `unattended` (`CheckInOptions`) an event outside the
 * check-in window refuses the whole save too, and so does a `didnt` on a
 * fixed event that is not tracked.
 */
export async function saveDayCheckInFor(
  userId: string,
  input: unknown,
  rules: CheckInOptions = {},
): Promise<SaveDayCheckInResult> {
  const parsed = saveDayCheckInSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { entries } = parsed.data
  const ids = entries.map((e) => e.eventId)
  const now = new Date()

  try {
    const rows = await db
      .select({
        id: events.id,
        seriesId: events.seriesId,
        startAt: events.startAt,
        endAt: events.endAt,
        fixed: events.fixed,
        tracked: events.tracked,
      })
      .from(events)
      .where(and(eq(events.userId, userId), inArray(events.id, ids)))
    const byId = new Map(rows.map((r) => [r.id, r]))
    if (ids.some((id) => !byId.has(id))) return { error: EVENT_NOT_FOUND }
    // occurred_at is NOT NULL and keys the weekly measure: an untimed event has no week.
    if (rows.some((r) => r.startAt === null)) return { error: EVENT_HAS_NO_TIME }

    const did = entries.filter((e) => e.answer === 'did').map((e) => e.eventId)
    const didnt = entries.filter((e) => e.answer === 'didnt').map((e) => e.eventId)

    const window = rules.unattended === true ? await checkInWindowFor(userId, now) : null
    if (window !== null) {
      if (rows.some((r) => outsideWindow(r, window))) return { error: CHECK_IN_WINDOW_ERROR }
      if (didnt.some((id) => fixedAndSweepable(byId.get(id)!))) return { error: FIXED_DIDNT_ERROR }
    }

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

    if (window === null) {
      // The app's order: the answer, then the status. Same rule as saveCheckIn:
      // did → completed, didn't → pending. neon-http has no transactions; a
      // re-save repairs a status update that failed here.
      if (!(await saveAnswers(userId, entries, byId, now))) return { error: SAVE_FAILED }
      await updateStatus(userId, did, 'completed', now, null)
      await updateStatus(userId, didnt, 'pending', now, null)
    } else {
      // Unattended, the status goes first: its UPDATE carries the rules, so an
      // event that left the window or was fixed after the read stops the save
      // before any answer is written. With one entry nothing at all is written
      // then; with several, an earlier row's status may already be.
      const allowed =
        (await updateStatus(userId, did, 'completed', now, window)) &&
        (await updateStatus(userId, didnt, 'pending', now, window))
      if (!allowed) {
        revalidateCheckIns()
        return { error: CHECK_IN_WINDOW_ERROR }
      }
      // The status is written by now. An answer that is not (a session check-in
      // landed since the read) is a failure, and a re-save repairs it.
      if (!(await saveAnswers(userId, entries, byId, now))) {
        revalidateCheckIns()
        return { error: SAVE_FAILED }
      }
    }
  } catch (error) {
    // The name only: a driver error holds the statement and its bound values, a note included.
    logger.error({ userId, errorName: errorName(error) }, 'saveDayCheckIn failed')
    return { error: SAVE_FAILED }
  }

  revalidateCheckIns()
  return { data: { savedAt: now.toISOString() } }
}
