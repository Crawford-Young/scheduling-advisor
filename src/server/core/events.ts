import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events, goals } from '@/db/schema'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { logger } from '@/lib/logger'
import { NOT_FOUND } from '@/lib/refusals'
import {
  MAX_TITLE_LENGTH,
  createEventSchema,
  updateEventSchema,
  deleteEventSchema,
} from '@/lib/schemas/event'
import { refillHeldDays } from '@/server/generation'
import { heldSeriesIds } from '@/server/google-import/released-starts'
import { resolveSharingFor } from '@/server/sharing-defaults'

// The single-event core (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable: every function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrappers in
// src/server/actions/events.ts). Validation, the fixed guard, the
// merge-then-validate step and revalidation live here, so every caller shares
// one write path. tests/unit/server-core-boundary.test.ts enforces the boundary.

export type EventRow = (typeof events)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
interface EventSaved {
  readonly data: EventRow
}
interface EventDeleted {
  readonly data: { readonly success: boolean }
}
interface Failure {
  readonly error: unknown
}
export type EventResult = EventSaved | Failure
export type DeleteEventResult = EventDeleted | Failure

/** Lives in the pure `src/lib/fixed-refusals.ts`, so the client can toast it (#888). */
export { FIXED_EVENT_ERROR }
/** A delete with `unlessFixed` left the event alone: a goal of the caller's names it as its done event. */
export const GOAL_DONE_EVENT_ERROR = 'This event marks a goal as done'
export const INSERT_FAILED = 'Insert failed'

/** What a caller with no person at the screen (an MCP tool) asks of a core write. */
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
}

function instantMs(value: Date | string | null): number | null {
  return value === null ? null : new Date(value).getTime()
}

// True when the payload changes the event's time: a provided startAt/endAt/
// allDay whose value differs from the stored one (an equal value is no change).
function changesTime(
  fields: {
    readonly startAt?: string | null
    readonly endAt?: string | null
    readonly allDay?: boolean
  },
  current: EventRow,
): boolean {
  return (
    (fields.startAt !== undefined && instantMs(fields.startAt) !== instantMs(current.startAt)) ||
    (fields.endAt !== undefined && instantMs(fields.endAt) !== instantMs(current.endAt)) ||
    (fields.allDay !== undefined && fields.allDay !== current.allDay)
  )
}

function revalidateEventPages(): void {
  revalidatePath('/calendar')
  revalidatePath('/events')
}

function ownedEvent(userId: string, id: string): SQL | undefined {
  return and(eq(events.id, id), eq(events.userId, userId))
}

/** The row a single-event write may touch: the caller's, and with `unlessFixed` only while not fixed. */
function writableEvent(userId: string, id: string, options: WriteOptions): SQL | undefined {
  const owned = ownedEvent(userId, id)
  return options.unlessFixed === true ? and(owned, eq(events.fixed, false)) : owned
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
 * Why a write touched no row. Without `unlessFixed` only a missing row can be
 * the reason. With it, a row that is still there was fixed when the statement
 * ran: one read tells the two apart, after the write and never as its guard.
 */
async function untouchedReason(userId: string, id: string, options: WriteOptions): Promise<string> {
  if (options.unlessFixed !== true) return NOT_FOUND
  const [row] = await db
    .select({ id: events.id })
    .from(events)
    .where(ownedEvent(userId, id))
    .limit(1)
  return row ? FIXED_EVENT_ERROR : NOT_FOUND
}

/**
 * Why a delete removed no row. As `untouchedReason`, with one more reason: a
 * row that is still there and is not fixed was kept by the goal condition.
 * The row's own flag tells the two apart, so no goal is read.
 */
async function undeletedReason(userId: string, id: string, options: WriteOptions): Promise<string> {
  if (options.unlessFixed !== true) return NOT_FOUND
  const [row] = await db
    .select({ fixed: events.fixed })
    .from(events)
    .where(ownedEvent(userId, id))
    .limit(1)
  if (!row) return NOT_FOUND
  return row.fixed ? FIXED_EVENT_ERROR : GOAL_DONE_EVENT_ERROR
}

/** Validates `input` and inserts one standalone event owned by `userId`. */
export async function createEventFor(userId: string, input: unknown): Promise<EventResult> {
  const parsed = createEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const data = parsed.data

  // Omitted visibility / location / description flags follow the caller's
  // calendarPrefs (cybond-specs#8), shared with createSeries and createEvents.
  const sharing = await resolveSharingFor(userId, data)

  // No server-side seeding here — a created event is a standalone/one-off
  // original; only planSeriesGeneration (src/server/generation.ts) plans
  // events from an event series' rule.
  const [event] = await db
    .insert(events)
    .values({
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
      details: data.details ?? [],
      remindMinutesBefore: data.remindMinutesBefore ?? null,
    })
    .returning()

  if (!event) return { error: INSERT_FAILED }

  revalidateEventPages()
  logger.info({ userId, eventId: event.id }, 'Event created')
  return { data: event }
}

/** Validates `input` and updates one event, only when `userId` owns it. */
export async function updateEventFor(
  userId: string,
  input: unknown,
  options: WriteOptions = {},
): Promise<EventResult> {
  const parsed = updateEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { id, ...fields } = parsed.data

  const [current] = await db.select().from(events).where(ownedEvent(userId, id)).limit(1)

  if (!current) return { error: NOT_FOUND }

  // Fixed guard (cybond-specs#9): a fixed event's time can't change unless the
  // SAME call un-fixes it (the edit dialog's "turn Fixed off and move" save).
  // Cy calls this path too, so the guard lives here, not only in the client;
  // calendar moves/resizes are refused here as well (the library blocks them
  // client-side first via `locked`).
  if (current.fixed && fields.fixed !== false && changesTime(fields, current)) {
    return { error: FIXED_EVENT_ERROR }
  }

  // Merge-then-validate (A9 hardening): a partial payload can enforce field-level rules but not the
  // endAt>startAt cross-field invariant it can't see — e.g. an endAt-only
  // edit could otherwise invert a previously-valid row. Merge the input over
  // the stored row and re-validate the WHOLE object against the full create
  // schema BEFORE writing. A sent title already met its cap in updateEventSchema;
  // a stored one from before the cap (#423) stands in cut to it, so it never
  // blocks an edit that leaves it alone, and the write keeps it whole.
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

  const revalidated = createEventSchema.safeParse(merged)
  if (!revalidated.success) return { error: z.flattenError(revalidated.error) }

  // Events are independent originals — every field (including status/fixed)
  // is updatable directly on its own row, with NO grouped-edit guard and no
  // sibling lookup. Only explicitly-provided keys are written (undefined =
  // "leave unchanged"), so a partial payload from e.g. a fixed toggle never
  // clobbers unrelated fields.
  const updateValues: Partial<EventInsert> = { updatedAt: new Date() }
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
  if (fields.details !== undefined) updateValues.details = fields.details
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

  const [updated] = await db
    .update(events)
    .set(updateValues)
    .where(writableEvent(userId, id, options))
    .returning()

  if (!updated) return { error: await untouchedReason(userId, id, options) }

  revalidateEventPages()
  logger.info({ userId, eventId: id }, 'Event updated')
  return { data: updated }
}

/** What a DELETE says of its row, for `refillFreedDays`. */
function freedColumns() {
  return {
    id: events.id,
    startAt: events.startAt,
    endAt: events.endAt,
    allDay: events.allDay,
    held: heldSeriesIds(),
  }
}

/** The delete has happened: a refill that fails is logged, and the day stays empty. */
async function refillFreedDays(
  userId: string,
  eventId: string,
  row: Pick<EventRow, 'startAt' | 'endAt' | 'allDay'> & { readonly held: string[] | null },
): Promise<void> {
  const { startAt, endAt, allDay, held } = row
  if (!held?.length || startAt === null) return
  try {
    const refilled = await refillHeldDays(userId, held, { startAt, endAt, allDay })
    logger.info({ userId, eventId, refilled }, 'Days a deleted event held refilled')
  } catch (error) {
    logger.error({ error, userId, eventId }, 'Refilling the days a deleted event held failed')
  }
}

/**
 * Validates `input` and deletes one event, only when `userId` owns it. With
 * `unlessFixed` a fixed event and an active goal's done event are left alone,
 * and the answer says which. Without it, deleting a fixed row that held a day of
 * a live imported series gives that day back (#1119).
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
    .returning(options.unlessFixed === true ? { id: events.id } : freedColumns())

  const [gone] = deleted
  if (!gone) return { error: await undeletedReason(userId, id, options) }
  if ('held' in gone) await refillFreedDays(userId, id, gone)

  revalidateEventPages()
  logger.info({ userId, eventId: id }, 'Event deleted')
  return { data: { success: true } }
}
