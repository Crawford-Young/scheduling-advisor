import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, checkIns, events, goals } from '@/db/schema'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import {
  SESSION_CHECK_IN_ERROR,
  WHOLE_EVENT_ITEM_ID,
  saveDayCheckInChangesSchema,
  saveDayCheckInSchema,
  wholeEventResults,
  type DayAnswer,
  type DayCheckInChange,
} from '@/lib/day-check-in'
import { RATING_EDIT_DAYS_BACK } from '@/lib/day-rating'
import { CHECK_IN_GONE_ERROR, CHECK_IN_SAVE_FAILED, NO_TIME } from '@/lib/refusals'
import { currentSeriesId, lockEvents, lockSeriesOfEvents } from '@/server/check-in-writes'

// The day check-in core (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable: the function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrapper in
// src/server/actions/day-reflection.ts). The strict parse, the session
// check-in guard and revalidation live here, so every caller shares one write
// path. tests/unit/server-core-boundary.test.ts enforces the boundary.

interface DayCheckInSaved {
  readonly data: { readonly savedAt: string }
}
interface Failure {
  readonly error: unknown
}
export type SaveDayCheckInResult = DayCheckInSaved | Failure
export { CHECK_IN_GONE_ERROR }

export const EVENT_NOT_FOUND = 'Event not found'
/** A note was sent for an event whose stored answer is gone: the page is out of date. */
export const DAY_CHECK_IN_GONE_ERROR =
  'This check-in changed since the page loaded. Check it and save again.'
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
 * What an unattended caller hears for a `didnt` on an event that is completed,
 * unless it was told it may reopen one. It names no scope: the caller that
 * knows why it may not (the MCP tool) says so in its own words.
 */
export const COMPLETED_DIDNT_ERROR =
  'This event is marked as done, so it cannot be marked as not done from here.'
/**
 * What an unattended caller hears for a check-in, either answer, on an event
 * one of the person's goals names as its done event, unless it was told it
 * may change a goal's state. It names no goal and no scope: the caller that
 * knows why it may not (the MCP tool) says so in its own words.
 */
export const GOAL_DONE_CHECK_IN_ERROR =
  'This event marks a goal as done, so it cannot be checked in from here.'
const COMPLETED = 'completed'
/** The status of a whole-event result that stands for a `didnt` (`wholeEventResults`). */
const SKIPPED = 'skipped'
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
   * the read alone could be raced; the session check-in guard is in that
   * WHERE too, for the same reason). Both are there because a `didnt` sets an
   * event back to `pending`, and the app's TTL sweep
   * (src/server/actions/event-ttl.ts) hard-deletes a pending event with
   * `tracked = false` once it ended before the person's cutoff. The sweep
   * skips a fixed event and a goal's done event; nothing else.
   *
   * - The window (`CHECK_IN_WINDOW_ERROR`), for either answer: refuse an event
   *   that has not started, or that ended more than `CHECK_IN_WINDOW_DAYS`
   *   ago, or before the person's own TTL cutoff (`calendar_prefs.ttl_days`).
   * - The fixed rule (`FIXED_DIDNT_ERROR`), for a `didnt` only: refuse an
   *   event that is fixed and not tracked, whatever its status. The sweep
   *   leaves a fixed event alone, so this is the second of two guards and
   *   does not lean on the first: no caller without a person at the screen
   *   sets a fixed event back to the one status the sweep acts on. A `did`
   *   is saved: it can only keep an event from the sweep.
   *
   * A third rule comes with them, unless `reopenCompleted` lifts it:
   *
   * - The completed rule (`COMPLETED_DIDNT_ERROR`), for a `didnt` only: refuse
   *   an event whose status is `completed`, or whose saved whole-event answer
   *   is a `did` (the app writes the answer, then the status, so a `did` can
   *   sit under a status that is still `pending`). A `did`, and a `didnt` on
   *   a pending event with no saved `did`, are saved: nothing goes down. The
   *   status half is in the status UPDATE's WHERE, the answer half in the
   *   upsert's own.
   *
   * And a fourth, unless `goalDoneEvent` lifts it:
   *
   * - The done-event rule (`GOAL_DONE_CHECK_IN_ERROR`), for either answer:
   *   refuse an event one of the person's goals names as its done event. The
   *   event's status is that goal's state (completed is the goal done), so a
   *   check-in on it changes the goal. The rule is in the status UPDATE's
   *   WHERE alone; a read after a refused UPDATE names the reason.
   *
   * A third argument, never a key of `input`: no `'use server'` wrapper
   * passes it, so the app's save is exactly what it was.
   */
  readonly unattended?: boolean
  /**
   * Read only beside `unattended`: let a `didnt` set a completed event back
   * to `pending`, or replace a saved `did`. Only exactly `true` lifts the
   * completed rule, so an unattended caller that says nothing is held to it. The window and the
   * fixed rule are not lifted. The MCP tool passes it only for a grant that
   * may change events (`cybond.write`).
   */
  readonly reopenCompleted?: boolean
  /**
   * Read only beside `unattended`: let a check-in, `did` or `didnt`, be saved
   * on an event a goal names as its done event. Only exactly `true` lifts the
   * done-event rule. The MCP tool passes it only for a grant that may change
   * events (`cybond.write`).
   */
  readonly goalDoneEvent?: boolean
}

/** What an unattended save is held to: the window, and whether a completed event may be reopened. */
interface UnattendedRules {
  readonly window: CheckInWindow
  readonly keepCompleted: boolean
  /** Whether a goal's done event must be left as it is. */
  readonly keepGoalState: boolean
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

interface EventStatus {
  readonly status: string
}

interface SavedResult {
  readonly status: string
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
 * "This event holds no session check-in", as a condition inside the status
 * UPDATE: the session check-in guard, read again by the write itself. A
 * session page's save that lands after the guard's read (its answer, then its
 * status) is then not written over.
 */
function noSessionCheckIn(userId: string): SQL {
  return notExists(
    db
      .select({ id: checkIns.id })
      .from(checkIns)
      .where(
        and(
          eq(checkIns.eventId, events.id),
          eq(checkIns.userId, userId),
          isNotNull(checkIns.routeId),
        ),
      ),
  )
}

/**
 * "No goal of the caller's names this event as its done event", as a
 * condition inside the status UPDATE, bound to the owner as every statement
 * here is. Unlike the delete guard (`notGoalDoneEvent` in
 * src/server/core/events.ts), an archived goal still counts here (#279).
 */
function notGoalDoneEvent(userId: string): SQL {
  return notExists(
    db
      .select({ id: goals.id })
      .from(goals)
      .where(and(eq(goals.doneEventId, events.id), eq(goals.userId, userId))),
  )
}

/**
 * Whether a goal of the caller's names one of `ids` as its done event. Read
 * only after a status UPDATE wrote fewer rows than it was given, to name the
 * reason: never the guard, which is the UPDATE's own WHERE.
 */
async function anyGoalDoneEvent(userId: string, ids: readonly string[]): Promise<boolean> {
  const naming = await db
    .select({ eventId: goals.doneEventId })
    .from(goals)
    .where(and(eq(goals.userId, userId), inArray(goals.doneEventId, [...ids])))
  return naming.length > 0
}

/**
 * Whether this fixed event is of the kind the TTL sweep deletes once pending:
 * not tracked. The sweep skips a fixed event itself, so this is what would be
 * left to it were the event unfixed, or the sweep's own skip lost. The end
 * time is left out here because the person can add one later.
 */
function fixedAndSweepable(event: EventFlags): boolean {
  return event.fixed && !event.tracked
}

/** The same rule as `fixedAndSweepable`, negated, as a condition inside a `didnt`'s UPDATE. */
function notFixedAndSweepable(): SQL | undefined {
  return or(eq(events.fixed, false), eq(events.tracked, true))
}

/** Whether a `didnt` would take this event's status down: it is completed. */
function isCompleted(event: EventStatus): boolean {
  return event.status === COMPLETED
}

/** The same rule as `isCompleted`, negated, as a condition inside a `didnt`'s UPDATE. */
function notCompleted(): SQL {
  return ne(events.status, COMPLETED)
}

/**
 * Whether a saved whole-event answer is a `did`: its one result is anything
 * but `skipped`. Results with nothing in them cannot be read as a `didnt`.
 */
function isSavedDid(results: readonly SavedResult[]): boolean {
  return results[0]?.status !== SKIPPED
}

/**
 * The same rule as `isSavedDid`, negated, as a condition inside the upsert: a
 * row is replaced when it holds a `didnt`, or when the new answer is a `did`.
 * Fixed text, no value of the caller's.
 */
function keepsSavedDid(): SQL {
  return sql.raw(
    `("check_ins"."results" -> 0 ->> 'status' = '${SKIPPED}' or excluded.results -> 0 ->> 'status' <> '${SKIPPED}')`,
  )
}

/** Whether a `didnt` would replace a saved whole-event `did` of one of `ids`. */
async function anySavedDid(userId: string, ids: readonly string[]): Promise<boolean> {
  if (ids.length === 0) return false
  const saved = await db
    .select({ results: checkIns.results })
    .from(checkIns)
    .where(
      and(
        eq(checkIns.userId, userId),
        inArray(checkIns.eventId, [...ids]),
        isNull(checkIns.routeId),
      ),
    )
  return saved.some((row) => isSavedDid(row.results))
}

/** The conditions a `didnt`'s UPDATE carries on top of the window. */
function reopenConditions(rules: UnattendedRules): (SQL | undefined)[] {
  return [notFixedAndSweepable(), ...(rules.keepCompleted ? [notCompleted()] : [])]
}

/**
 * Sets the status of `ids`. With rules the UPDATE is conditional on the
 * window, on the event holding no session check-in and (unless lifted) on no
 * goal naming it as its done event, and on the fixed and completed rules
 * when it sets `pending`, and answers whether every row was
 * written; without them it always answers true.
 *
 * Without rules several events are locked in id order by a statement of their
 * own, in the UPDATE's batch. With rules each event has an UPDATE of its own,
 * in id order: a transaction with one event has no order to keep. The first
 * one refused stops the rest.
 */
async function updateStatus(
  userId: string,
  ids: readonly string[],
  status: typeof COMPLETED | 'pending',
  now: Date,
  rules: UnattendedRules | null,
): Promise<boolean> {
  if (ids.length === 0) return true
  const owner = eq(events.userId, userId)
  if (rules === null) {
    const write = db
      .update(events)
      .set({ status, updatedAt: now })
      .where(and(owner, inArray(events.id, [...ids])))
    if (ids.length === 1) await write
    else await db.batch([lockEvents(userId, ids, 'no key update'), write])
    return true
  }
  const reopens = status === 'pending' ? reopenConditions(rules) : []
  const goalRule = rules.keepGoalState ? [notGoalDoneEvent(userId)] : []
  for (const id of ids) {
    const written = await db
      .update(events)
      .set({ status, updatedAt: now })
      .where(
        and(
          owner,
          inArray(events.id, [id]),
          insideWindow(rules.window),
          noSessionCheckIn(userId),
          ...reopens,
          ...goalRule,
        ),
      )
      .returning({ id: events.id })
    if (written.length === 0) return false
  }
  return true
}

interface CheckedInEvent {
  readonly startAt: Date | null
}

/** An entry that names its answer; an undefined note is kept as stored. */
interface AnsweredEntry extends DayCheckInChange {
  readonly answer: DayAnswer
}

/** An entry that names its note alone. */
interface NoteEntry {
  readonly eventId: string
  readonly note: string
}

/** The upsert's results; for the events in `keepNote`, with the note already stored. */
function resultsToStore(keepNote: readonly string[]): SQL {
  const sent = sql.raw('excluded.results')
  if (keepNote.length === 0) return sent
  const storedNote = sql`${checkIns.results} -> 0 -> 'note'`
  return sql`case when ${inArray(checkIns.eventId, [...keepNote])} and ${storedNote} is not null
    then jsonb_set(${sent}, '{0,note}', ${storedNote}) else ${sent} end`
}

/** The caller's own day answers on `eventIds`: the rows a note alone can go in. */
function wholeEventAnswers(userId: string, eventIds: readonly string[]): SQL | undefined {
  return and(
    eq(checkIns.userId, userId),
    inArray(checkIns.eventId, [...eventIds]),
    isNull(checkIns.routeId),
    sql`${checkIns.results} -> 0 ->> 'itemId' = ${WHOLE_EVENT_ITEM_ID}`,
  )
}

/** Whether every note has an answer to go in: asked before any of them is written. */
async function everyNoteHasAnswer(userId: string, notes: readonly NoteEntry[]): Promise<boolean> {
  if (notes.length === 0) return true
  const ids = notes.map((note) => note.eventId)
  const rows = await db
    .select({ eventId: checkIns.eventId })
    .from(checkIns)
    .where(wholeEventAnswers(userId, ids))
  return rows.length === notes.length
}

/**
 * Writes each note into its stored whole-event answer, which it neither reads
 * back nor changes, and gives the check-in the event's current start and
 * series. Answers whether every one had an answer to go in; it stops at the
 * first that did not, and the notes before it stay written.
 */
async function saveNotes(
  userId: string,
  notes: readonly NoteEntry[],
  byId: ReadonlyMap<string, CheckedInEvent>,
  now: Date,
): Promise<boolean> {
  for (const { eventId, note } of notes) {
    // The series lock first, as in `saveAnswers`: the write may name a new series.
    const [, written] = await db.batch([
      lockSeriesOfEvents(userId, [eventId]),
      db
        .update(checkIns)
        .set({
          results:
            note === ''
              ? sql`${checkIns.results} #- '{0,note}'`
              : sql`jsonb_set(${checkIns.results}, '{0,note}', to_jsonb(${note}::text))`,
          seriesId: currentSeriesId(userId, eventId),
          occurredAt: byId.get(eventId)!.startAt!,
          updatedAt: now,
        })
        .where(wholeEventAnswers(userId, [eventId]))
        .returning({ id: checkIns.id }),
    ])
    if (written.length === 0) return false
  }
  return true
}

/**
 * Upserts one route-less `check_ins` row per entry and answers whether every
 * one was written. Each entry's event must be in `byId`, with a start time.
 * With `keepDid` a `didnt` does not replace a saved `did`: that row is skipped.
 */
async function saveAnswers(
  userId: string,
  entries: readonly AnsweredEntry[],
  byId: ReadonlyMap<string, CheckedInEvent>,
  now: Date,
  keepDid: boolean,
): Promise<boolean> {
  if (entries.length === 0) return true
  const eventIds = entries.map((entry) => entry.eventId)
  const keepNote = entries.filter((e) => e.note === undefined).map((e) => e.eventId)
  // The series, then the events, then the upsert's check-ins: the order Undo
  // locks them in. A bulk delete locks no series: the events, then the check-ins.
  const [, , written] = await db.batch([
    lockSeriesOfEvents(userId, eventIds),
    lockEvents(userId, eventIds, 'key share'),
    db
      .insert(checkIns)
      .values(
        entries.map((entry) => ({
          userId,
          eventId: entry.eventId,
          seriesId: currentSeriesId(userId, entry.eventId),
          routeId: null,
          occurredAt: byId.get(entry.eventId)!.startAt!,
          results: wholeEventResults(entry.answer, entry.note),
          createdAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: checkIns.eventId,
        set: {
          seriesId: sql.raw('excluded.series_id'),
          occurredAt: sql.raw('excluded.occurred_at'),
          results: resultsToStore(keepNote),
          updatedAt: now,
        },
        // Only the caller's own day rows: a session check-in (with a route)
        // that landed after the caller's read is skipped, and the count catches it.
        setWhere: and(
          eq(checkIns.userId, userId),
          isNull(checkIns.routeId),
          ...(keepDid ? [keepsSavedDid()] : []),
        ),
      })
      .returning({ id: checkIns.id }),
  ])
  return written.length === entries.length
}

function revalidateCheckIns(): void {
  revalidatePath('/check-in')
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
 * fixed event that is not tracked, or on an event that is completed or holds
 * a saved `did` unless `reopenCompleted` allows it, and either answer on a
 * goal's done event unless `goalDoneEvent` allows it. With `changesOnly` an
 * entry names only what changed (`saveDayCheckInChangesFor`).
 */
export async function saveDayCheckInFor(
  userId: string,
  input: unknown,
  rules: CheckInOptions = {},
  changesOnly = false,
): Promise<SaveDayCheckInResult> {
  const parsed = (changesOnly ? saveDayCheckInChangesSchema : saveDayCheckInSchema).safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  // A whole answer with no note clears the stored one.
  const sent: readonly DayCheckInChange[] = changesOnly
    ? parsed.data.entries
    : parsed.data.entries.map((entry) => ({ ...entry, note: entry.note ?? '' }))
  // In event id order: the upsert locks check-ins in the order of its rows, so
  // two saves of the same events wait for each other in turn. The events are
  // locked in the same order, by statements of their own before the writes
  // (`lockEvents`, src/server/check-in-writes.ts).
  const entries = [...sent].sort((a, b) => (a.eventId < b.eventId ? -1 : 1))
  const ids = entries.map((e) => e.eventId)
  const answers = entries.filter((e): e is AnsweredEntry => e.answer !== undefined)
  const notes = entries.flatMap(({ eventId, answer, note }) =>
    answer === undefined && note !== undefined ? [{ eventId, note }] : [],
  )
  const now = new Date()

  try {
    const rows = await db
      .select({
        id: events.id,
        startAt: events.startAt,
        endAt: events.endAt,
        fixed: events.fixed,
        tracked: events.tracked,
        status: events.status,
      })
      .from(events)
      .where(and(eq(events.userId, userId), inArray(events.id, ids)))
    const byId = new Map(rows.map((r) => [r.id, r]))
    if (ids.some((id) => !byId.has(id))) return { error: EVENT_NOT_FOUND }
    // occurred_at is NOT NULL and keys the weekly measure: an untimed event has no week.
    if (rows.some((r) => r.startAt === null)) return { error: NO_TIME }

    const did = entries.filter((e) => e.answer === 'did').map((e) => e.eventId)
    const didnt = entries.filter((e) => e.answer === 'didnt').map((e) => e.eventId)

    const held: UnattendedRules | null =
      rules.unattended === true
        ? {
            window: await checkInWindowFor(userId, now),
            keepCompleted: rules.reopenCompleted !== true,
            keepGoalState: rules.goalDoneEvent !== true,
          }
        : null
    if (held !== null) {
      if (rows.some((r) => outsideWindow(r, held.window))) return { error: CHECK_IN_WINDOW_ERROR }
      if (didnt.some((id) => fixedAndSweepable(byId.get(id)!))) return { error: FIXED_DIDNT_ERROR }
      if (held.keepCompleted) {
        if (didnt.some((id) => isCompleted(byId.get(id)!))) return { error: COMPLETED_DIDNT_ERROR }
        if (await anySavedDid(userId, didnt)) return { error: COMPLETED_DIDNT_ERROR }
      }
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

    // A note with no answer refuses before anything is written. One that goes
    // between that read and its write stops the save part way.
    if (!(await everyNoteHasAnswer(userId, notes))) return { error: DAY_CHECK_IN_GONE_ERROR }
    if (!(await saveNotes(userId, notes, byId, now))) {
      revalidateCheckIns()
      return { error: CHECK_IN_SAVE_FAILED }
    }

    if (held === null) {
      // The app's order: the answer, then the status. Same rule as saveCheckInChanges:
      // did → completed, didn't → pending. neon-http has no transactions; a
      // retry repairs a status update that failed here, while its page still
      // counts the answer as changed.
      if (!(await saveAnswers(userId, answers, byId, now, false)))
        return { error: CHECK_IN_SAVE_FAILED }
      await updateStatus(userId, did, COMPLETED, now, null)
      await updateStatus(userId, didnt, 'pending', now, null)
    } else {
      // Unattended, the status goes first: its UPDATE carries the rules, so an
      // event that left the window, was fixed, was completed, was checked in
      // on its session page after the read, or is a goal's done event the
      // caller may not change, stops the save before any answer
      // is written. With one entry nothing at all is written
      // then; with several, an earlier row's status may already be.
      const allowed =
        (await updateStatus(userId, did, COMPLETED, now, held)) &&
        (await updateStatus(userId, didnt, 'pending', now, held))
      if (!allowed) {
        revalidateCheckIns()
        // One read, after the refusal and never as its guard, tells a goal's
        // done event from every other reason the UPDATE had.
        const goalDone = held.keepGoalState && (await anyGoalDoneEvent(userId, ids))
        return { error: goalDone ? GOAL_DONE_CHECK_IN_ERROR : CHECK_IN_WINDOW_ERROR }
      }
      // The status is written by now. An answer that is not (a session
      // check-in landed since the read, or a `did` this save may not replace)
      // is a failure.
      if (!(await saveAnswers(userId, answers, byId, now, held.keepCompleted))) {
        revalidateCheckIns()
        return { error: CHECK_IN_SAVE_FAILED }
      }
    }
  } catch (error) {
    // The name only: a driver error holds the statement and its bound values, a note included.
    logger.error({ userId, errorName: errorName(unwrapQueryError(error)) }, 'saveDayCheckIn failed')
    return { error: CHECK_IN_SAVE_FAILED }
  }

  revalidateCheckIns()
  return { data: { savedAt: now.toISOString() } }
}

/** Refusals for what changed since the page was read. */
const CHANGED_SINCE_READ: ReadonlySet<unknown> = new Set([
  EVENT_NOT_FOUND,
  NO_TIME,
  SESSION_CHECK_IN_ERROR,
  DAY_CHECK_IN_GONE_ERROR,
])

/**
 * Saves only what each entry names: a note alone leaves the answer and the
 * event's status as stored, an answer alone leaves the note. Each part is one
 * write over the row as it is then, so an answer and a note saved at the same
 * moment both stay, and of two saves of the same part the later one stays.
 * Refuses as `saveDayCheckInFor` does, and, with nothing written, a note
 * whose answer is gone. An answer removed while the save runs can still stop
 * it after earlier notes are written. A refusal for what changed since the page
 * was read has the page read again: its row then shows what is stored, and the
 * rest can be saved.
 */
export async function saveDayCheckInChangesFor(
  userId: string,
  input: unknown,
): Promise<SaveDayCheckInResult> {
  const result = await saveDayCheckInFor(userId, input, {}, true)
  if ('error' in result && CHANGED_SINCE_READ.has(result.error)) revalidateCheckIns()
  return result
}
