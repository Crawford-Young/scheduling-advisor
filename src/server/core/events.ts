import { isDeepStrictEqual } from 'node:util'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, goals } from '@/db/schema'
import { dropMarks, markEdited, samePlan, withOwnPlanFlag } from '@/lib/edited-marks'
import { changesTime, instantMs } from '@/lib/event-time-change'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { logger } from '@/lib/logger'
import { mergeDetails } from '@/lib/details-merge'
import { DETAILS_FULL, NOT_FOUND, PLAN_CHANGED } from '@/lib/refusals'
import {
  parseStoredDetails,
  storedBlockShares,
  type DetailBlock,
  findExerciseBlock,
} from '@/lib/schemas/detail-blocks'
import {
  MAX_TITLE_LENGTH,
  createEventSchema,
  eventFieldsSchema,
  updateEventSchema,
  deleteEventSchema,
} from '@/lib/schemas/event'
import {
  TIME_CHANGED_ELSEWHERE,
  timeChangedSince,
  type EventTime,
  type TimeChangedElsewhere,
} from '@/lib/time-changed'
import {
  blocksSql,
  detailsStill,
  keptBlockIds,
  withStoredShared,
} from '@/server/core/shared-blocks'
import { changesBlockShares } from '@/server/core/sharing-by-hand'
import { saveSessionsFor } from '@/server/core/sharing-choices'
import { DELETED_COLUMNS, noteDeleted } from '@/server/delete-sessions'
import { createSharingFor } from '@/server/duplicate-sharing'
import { everyRowWritable } from '@/server/event-moves'
import { EVENT_ROW_COLUMNS, type EventRow } from '@/server/row-columns'

// The single-event core (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable: every function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrappers in
// src/server/actions/events.ts). Validation, the fixed guard, the
// merge-then-validate step and revalidation live here, so every caller shares
// one write path. tests/unit/server-core-boundary.test.ts enforces the boundary.

interface EventSaved {
  readonly data: EventRow
}
interface EventDeleted {
  readonly data: { readonly success: boolean }
}
interface Failure {
  readonly error: unknown
}
export type EventResult = EventSaved | TimeChangedElsewhere | Failure
export type DeleteEventResult = EventDeleted | Failure

/** Lives in the pure `src/lib/fixed-refusals.ts`, so the client can toast it (#888). */
export { FIXED_EVENT_ERROR }
/** A delete with `unlessFixed` left the event alone: a goal of the caller's names it as its done event. */
export const GOAL_DONE_EVENT_ERROR = 'This event marks a goal as done'
export const INSERT_FAILED = 'Insert failed'

/**
 * The conditions a caller puts on a core write. The callers with no person at
 * the screen (the MCP tools, Cy's calendar tools) set `unlessFixed`.
 */
export interface WriteOptions {
  /**
   * Write nothing when a row the write reaches is fixed, and say so. The
   * condition is part of the statement's own WHERE: neon-http has no
   * transactions, so a check read before the write would miss an event fixed
   * in the app between the two. It also covers what the app's own guard lets
   * through (a change that is not a move, a delete, `fixed: false` beside a
   * move), because an agent never changes a fixed event at all. A third
   * argument, never a key of `input`: no `'use server'` wrapper passes it, so
   * the app's writes are exactly what they were.
   *
   * On `deleteEventFor` it holds the delete to a second rule, in the same
   * WHERE: an event an active goal of the caller's names as its done event
   * stays too (`GOAL_DONE_EVENT_ERROR`). The person deletes it in the app,
   * where they see the goal. An archived goal protects nothing (#279), as in
   * the TTL sweep. One option for both, so no caller can ask for half of it.
   */
  readonly unlessFixed?: boolean
  /**
   * Whether the person at the screen confirmed changing or deleting a fixed
   * event, for a client whose question is asked away from this server (the phone
   * app's API). `false`: a fixed row is left alone, whatever the change. `true`:
   * it may be written, its time included. Either way the write's own WHERE holds
   * it, and an update's holds its `timeSeen` too. Absent, the web app's rules.
   */
  readonly confirmedFixed?: boolean
}

/** What `updateEventFor` alone can also be asked: a delete has no answer for it. */
export interface UpdateEventOptions extends WriteOptions {
  /**
   * The `details` value the caller read, exactly as stored: write nothing
   * (`PLAN_CHANGED`) when the row no longer holds it. The plan editor's save
   * sets it, since it writes back a list it read before. In the UPDATE's own
   * WHERE for the reason `unlessFixed` is.
   */
  readonly ifDetails?: unknown
  /**
   * The details the person started from, when the row may have moved to what they
   * typed since: what differs from these is marked `edited` too (`markEdited`).
   * Only on a session of a series, as every mark.
   */
  readonly editedFrom?: readonly DetailBlock[]
}

function revalidateEventPages(): void {
  revalidatePath('/calendar')
  revalidatePath('/events')
}

function ownedEvent(userId: string, id: string): SQL | undefined {
  return and(eq(events.id, id), eq(events.userId, userId))
}

/** The row a single-event write may touch: the caller's, and only while not fixed when an option says so. */
function writableEvent(userId: string, id: string, options: WriteOptions): SQL | undefined {
  const owned = ownedEvent(userId, id)
  const onlyUnfixed = options.unlessFixed === true || options.confirmedFixed === false
  return onlyUnfixed ? and(owned, eq(events.fixed, false)) : owned
}

/**
 * The row an update may change: a writable one, with `ifDetails` only while its
 * details are still those (jsonb equality, so key order never matters), and with
 * `confirmedFixed` only at the time `seen`, once no write of it is in flight.
 */
function updatableEvent(
  userId: string,
  id: string,
  options: UpdateEventOptions,
  seen: EventTime | undefined,
): SQL | undefined {
  const { ifDetails, confirmedFixed } = options
  const conditions = [writableEvent(userId, id, options)]
  if (ifDetails !== undefined) {
    conditions.push(sql`${events.details} = ${JSON.stringify(ifDetails)}::jsonb`)
  }
  if (confirmedFixed !== undefined) {
    const time = seen === undefined ? [] : [{ id, time: seen }]
    conditions.push(everyRowWritable({ userId, ids: [id], allowFixed: confirmedFixed, seen: time }))
  }
  return conditions.length === 1 ? conditions[0] : and(...conditions)
}

/** Whether the caller's row is still there with other details than `read`. */
async function detailsMoved(userId: string, id: string, read: unknown): Promise<boolean> {
  const [row] = await db
    .select({ details: events.details })
    .from(events)
    .where(ownedEvent(userId, id))
    .limit(1)
  return row !== undefined && !isDeepStrictEqual(row.details, read)
}

/**
 * "No active goal of the caller's names this row as its done event", inside a
 * DELETE on `events`: the TTL sweep's condition (src/server/actions/event-ttl.ts),
 * bound to the owner as every statement here is. An archived goal's done event
 * is not held, here or in the sweep (#279). Deleting such an event empties
 * `goals.done_event_id` (ON DELETE SET NULL).
 */
function notGoalDoneEvent(userId: string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.userId} = ${userId} AND ${goals.archivedAt} IS NULL)`
}

/**
 * The row a single-event delete may remove: the caller's, and with
 * `unlessFixed` only while it is not fixed and no active goal of theirs names it
 * as its done event.
 */
function deletableEvent(userId: string, id: string, options: WriteOptions): SQL | undefined {
  const writable = writableEvent(userId, id, options)
  return options.unlessFixed === true ? and(writable, notGoalDoneEvent(userId)) : writable
}

/**
 * Why an update touched no row. Without an option only a missing row can be the
 * reason. With one, a row that is still there was fixed, or its details were
 * no longer `ifDetails`, or its time no longer the one seen, when the statement
 * ran: one read tells them apart, after the write and never as its guard.
 */
async function untouchedReason(
  userId: string,
  id: string,
  options: UpdateEventOptions,
): Promise<string> {
  const { unlessFixed, ifDetails, confirmedFixed } = options
  if (unlessFixed !== true && ifDetails === undefined && confirmedFixed === undefined) {
    return NOT_FOUND
  }
  const [row] = await db
    .select({ fixed: events.fixed })
    .from(events)
    .where(ownedEvent(userId, id))
    .limit(1)
  if (!row) return NOT_FOUND
  if (row.fixed && (unlessFixed === true || confirmedFixed === false)) return FIXED_EVENT_ERROR
  if (ifDetails !== undefined) return PLAN_CHANGED
  return confirmedFixed === undefined ? FIXED_EVENT_ERROR : TIME_CHANGED_ELSEWHERE
}

/**
 * Why a delete removed no row. As `untouchedReason`, with one more reason: a
 * row that is still there and is not fixed was kept by the goal condition.
 * The row's own flag tells the two apart, so no goal is read.
 */
async function undeletedReason(userId: string, id: string, options: WriteOptions): Promise<string> {
  if (options.unlessFixed !== true && options.confirmedFixed !== false) return NOT_FOUND
  const [row] = await db
    .select({ fixed: events.fixed })
    .from(events)
    .where(ownedEvent(userId, id))
    .limit(1)
  if (!row) return NOT_FOUND
  return row.fixed || options.unlessFixed !== true ? FIXED_EVENT_ERROR : GOAL_DONE_EVENT_ERROR
}

async function ownEvent(userId: string, id: string): Promise<EventRow | undefined> {
  const [row] = await db
    .select(EVENT_ROW_COLUMNS)
    .from(events)
    .where(ownedEvent(userId, id))
    .limit(1)
  return row
}

/**
 * Validates `input` and inserts one standalone event owned by `userId`. Under
 * the client's own `id` a repeat inserts nothing and answers with the event the
 * first one made, when `userId` owns it; another user's row is never read.
 */
export async function createEventFor(userId: string, input: unknown): Promise<EventResult> {
  const parsed = createEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const data = parsed.data

  // Omitted visibility / location / description flags follow the caller's
  // calendarPrefs (cybond-specs#8), shared with createSeries and createEvents;
  // a Duplicate's are then capped at its source's current sharing.
  const sharing = await createSharingFor(userId, data)

  // No server-side seeding here — a created event is a standalone/one-off
  // original; only planSeriesGeneration (src/server/generation.ts) plans
  // events from an event series' rule.
  const [inserted] = await db
    .insert(events)
    .values({
      ...(data.id !== undefined && { id: data.id }),
      userId,
      title: data.title,
      description: data.description ?? null,
      location: data.location ?? null,
      startAt: data.startAt ? new Date(data.startAt) : null,
      endAt: data.endAt ? new Date(data.endAt) : null,
      allDay: data.allDay ?? false,
      color: data.color ?? null,
      visibility: sharing.visibility,
      locationVisible: sharing.locationVisible,
      descriptionVisible: sharing.descriptionVisible,
      tracked: data.tracked ?? false,
      weeklyTarget: data.weeklyTarget ?? null,
      fixed: data.fixed ?? false,
      details: dropMarks(data.details ?? []),
      remindMinutesBefore: data.remindMinutesBefore ?? null,
    })
    .onConflictDoNothing({ target: events.id })
    .returning(EVENT_ROW_COLUMNS)

  // Nothing inserted: the id is taken, by this same create when its answer was lost.
  const event = inserted ?? (data.id === undefined ? undefined : await ownEvent(userId, data.id))
  if (!event) return { error: INSERT_FAILED }

  revalidateEventPages()
  logger.info({ userId, eventId: event.id }, inserted ? 'Event created' : 'Event create repeated')
  return { data: event }
}

/**
 * A session's list as a save of it writes it: its items marked, and its plan
 * recorded as its own when the save changes it in any way, removing and
 * reordering included.
 */
function markedSession(
  sent: readonly DetailBlock[],
  stored: readonly DetailBlock[],
  from: readonly DetailBlock[] = stored,
): DetailBlock[] {
  const planOf = (details: readonly DetailBlock[]) => findExerciseBlock(details)?.plan ?? null
  const marked = markEdited(sent, stored, from)
  const changed = [stored, from].some((before) => !samePlan(planOf(before), planOf(sent)))
  return changed ? withOwnPlanFlag(marked, true) : marked
}

/** Validates `input` and updates one event, only when `userId` owns it. */
export async function updateEventFor(
  userId: string,
  input: unknown,
  options: UpdateEventOptions = {},
): Promise<EventResult> {
  const parsed = updateEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { id, timeSeen, ...fields } = parsed.data

  const [current] = await db
    .select(EVENT_ROW_COLUMNS)
    .from(events)
    .where(ownedEvent(userId, id))
    .limit(1)

  if (!current) return { error: NOT_FOUND }

  // An edit form's new time was worked out from the one it opened over: with
  // another time stored now nothing is written, and the form works it out again.
  const retimed = timeChangedSince(timeSeen, current)
  if (retimed) return retimed

  // Fixed guard (cybond-specs#9): a fixed event's time can't change unless the
  // SAME call un-fixes it (the edit dialog's "turn Fixed off and move" save).
  // Cy calls this path too, so the guard lives here, not only in the client;
  // calendar moves/resizes are refused here as well (the library blocks them
  // client-side first via `locked`).
  // With `confirmedFixed` the person's answer decides, for every change alike.
  const movesTime = changesTime(fields, current)
  const refusesFixed =
    options.confirmedFixed === undefined
      ? fields.fixed !== false && movesTime
      : !options.confirmedFixed
  if (current.fixed && refusesFixed) return { error: FIXED_EVENT_ERROR }

  // A form's list goes over the one stored now: what the person left alone stays
  // as stored, and the write below holds the list this was worked out over.
  const typedOver = fields.details !== undefined && fields.detailsBase !== undefined
  const details = typedOver
    ? mergeDetails(
        fields.details!,
        parseStoredDetails(current.details, 'event'),
        fields.detailsBase!,
        fields.detailsSharedChanged,
      )
    : fields.details
  if (details === null) return { error: DETAILS_FULL }

  // Merge-then-validate (A9 hardening): a partial payload can enforce field-level rules but not the
  // endAt>startAt cross-field invariant it can't see — e.g. an endAt-only
  // edit could otherwise invert a previously-valid row. Merge the input over
  // the stored row and re-validate the WHOLE object BEFORE writing. The
  // endAt>startAt rule applies only when this call changes the time: a stored
  // row may end when it starts (the Google import writes such rows), and an
  // edit that leaves its time alone, or resends it unchanged, must still save.
  // A sent title already met its cap in updateEventSchema; a stored one from
  // before the cap (#423) stands in cut to it, so it never blocks an edit that
  // leaves it alone, and the write keeps it whole.
  const merged = {
    title: (fields.title ?? current.title).slice(0, MAX_TITLE_LENGTH),
    startAt:
      fields.startAt !== undefined ? fields.startAt : (current.startAt?.toISOString() ?? null),
    endAt: fields.endAt !== undefined ? fields.endAt : (current.endAt?.toISOString() ?? null),
    allDay: fields.allDay !== undefined ? fields.allDay : current.allDay,
    color: fields.color !== undefined ? fields.color : current.color,
    location: fields.location !== undefined ? fields.location : current.location,
    description: fields.description !== undefined ? fields.description : current.description,
  }

  const revalidated = (movesTime ? createEventSchema : eventFieldsSchema).safeParse(merged)
  if (!revalidated.success) return { error: z.flattenError(revalidated.error) }

  // Events are independent originals — every field (including status/fixed)
  // is updatable directly on its own row, with NO grouped-edit guard and no
  // sibling lookup. Only explicitly-provided keys are written (undefined =
  // "leave unchanged"), so a partial payload from e.g. a fixed toggle never
  // clobbers unrelated fields.
  const now = new Date()
  const updateValues: PgUpdateSetSource<typeof events> = { updatedAt: now }
  if (fields.title !== undefined) updateValues.title = fields.title
  if (fields.description !== undefined) updateValues.description = fields.description
  if (fields.location !== undefined) updateValues.location = fields.location
  if (fields.startAt !== undefined) {
    updateValues.startAt = fields.startAt ? new Date(fields.startAt) : null
  }
  if (fields.endAt !== undefined) {
    updateValues.endAt = fields.endAt ? new Date(fields.endAt) : null
  }
  if (fields.allDay !== undefined) updateValues.allDay = fields.allDay
  if (fields.color !== undefined) updateValues.color = fields.color
  if (fields.visibility !== undefined) updateValues.visibility = fields.visibility
  if (fields.locationVisible !== undefined) updateValues.locationVisible = fields.locationVisible
  if (fields.descriptionVisible !== undefined) {
    updateValues.descriptionVisible = fields.descriptionVisible
  }
  if (fields.status !== undefined) updateValues.status = fields.status
  if (fields.fixed !== undefined) updateValues.fixed = fields.fixed
  if (fields.tracked !== undefined) updateValues.tracked = fields.tracked
  if (fields.weeklyTarget !== undefined) updateValues.weeklyTarget = fields.weeklyTarget
  // A details payload replaces the whole list; it was validated as a whole above.
  // Only a session of a series has a plan to hold its items back from, and to
  // record as its own when this write changes it. A form's list
  // keeps the Shared of the blocks it did not change, read from the row as it is
  // written, so one unshared since `current` was read stays so.
  let blocksChanged = false
  if (details !== undefined) {
    const marked =
      current.seriesId === null
        ? dropMarks(details)
        : markedSession(details, parseStoredDetails(current.details, 'event'), options.editedFrom)
    const kept = keptBlockIds(marked, fields.detailsSharedChanged)
    blocksChanged = changesBlockShares(marked, storedBlockShares(current.details), kept)
    updateValues.details =
      kept.length === 0 ? marked : withStoredShared(blocksSql(marked), events.details, kept)
  }
  if (fields.remindMinutesBefore !== undefined) {
    updateValues.remindMinutesBefore = fields.remindMinutesBefore
  }
  // Reminders (cybond-specs#5): a moved start or a new lead time re-arms the
  // reminder, so the sender (which only picks unsent rows) sends it again.
  const startMoved =
    fields.startAt !== undefined && instantMs(fields.startAt) !== instantMs(current.startAt)
  const leadChanged =
    fields.remindMinutesBefore !== undefined &&
    fields.remindMinutesBefore !== current.remindMinutesBefore
  if (startMoved || leadChanged) updateValues.reminderSentAt = null
  // Where a session of a series began stays known however often it moves.
  if (startMoved && current.seriesId !== null) {
    updateValues.movedFromAt = sql`coalesce(${events.movedFromAt}, ${events.startAt})`
  }

  const writable = updatableEvent(userId, id, options, timeSeen)
  const [updated] = await saveSessionsFor(
    userId,
    {
      ids: [id],
      set: updateValues,
      where: typedOver ? and(writable, detailsStill(events.details, current.details)) : writable,
      sent: current.seriesId === null ? null : fields,
      blocksChanged,
    },
    now,
  )

  if (!updated) {
    // The list moved between the read and the write: work it out over the new one.
    if (typedOver && (await detailsMoved(userId, id, current.details))) {
      return updateEventFor(userId, input, options)
    }
    return { error: await untouchedReason(userId, id, options) }
  }

  revalidateEventPages()
  logger.info({ userId, eventId: id }, 'Event updated')
  return { data: updated }
}

/**
 * Validates `input` and deletes one event, only when `userId` owns it. With
 * `unlessFixed` a fixed event and an active goal's done event are left alone,
 * and the answer says which.
 */
export async function deleteEventFor(
  userId: string,
  input: unknown,
  options: WriteOptions = {},
): Promise<DeleteEventResult> {
  const parsed = deleteEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { id } = parsed.data

  // Single-row delete — events carry no grouped-delete machinery.
  const deleted = await db
    .delete(events)
    .where(deletableEvent(userId, id, options))
    .returning(DELETED_COLUMNS)

  if (deleted.length === 0) return { error: await undeletedReason(userId, id, options) }
  await noteDeleted(userId, deleted)

  revalidateEventPages()
  logger.info({ userId, eventId: id }, 'Event deleted')
  return { data: { success: true } }
}
