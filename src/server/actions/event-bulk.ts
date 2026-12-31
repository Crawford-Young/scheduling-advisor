'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, inArray, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { logger } from '@/lib/logger'
import {
  deleteEventsSchema,
  editEventsSchema,
  moveEventsSchema,
  shownSeriesIdSchema,
  type EventMove,
} from '@/lib/schemas/event-bulk'
import { TIME_CHANGED_ELSEWHERE, timeChangedSince, type MovesRetimed } from '@/lib/time-changed'
import {
  updateSeriesDayFor,
  updateSeriesOccurrencesFor,
  type SeriesDayResult,
  type SeriesEditResult,
} from '@/server/core/series-edit'
import { saveSessionsFor } from '@/server/core/sharing-choices'
import { deleteSessions } from '@/server/delete-sessions'
import { everyRowWritable, moveEventRows } from '@/server/event-moves'
import type { EventRow } from '@/server/row-columns'
import { sessionUserId } from '@/server/session-user'

// The calendar's multi-select and drag actions (cybond-specs#19). Every export
// is a client-callable POST: identity comes only from auth() inside (through
// sessionUserId), and every read and write is scoped to the session user. Cy
// never calls these: its update and delete go through
// src/server/chat-event-writes.ts, guarded in the write. "All in series" and
// "Every <Weekday>" are thin wrappers over the shared core
// (src/server/core/series-edit.ts, cybond-specs#37 and #46).

interface Ok<T> {
  readonly data: T
}
interface Failure {
  readonly error: unknown
}
interface Refused {
  readonly error: string
}
type Result<T> = Ok<T> | Failure

interface StoredRow {
  readonly id: string
  readonly fixed: boolean
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
}

const NOT_FOUND = 'Not found'
// A write that matched no row, though every row reads writable.
const WRITE_FAILED = "Couldn't save that change. Try again."

// Reads the rows by id AND user, for the refusal: every id must be the
// caller's, and a fixed row needs `allowFixed` (the person confirmed it). The
// write checks both again itself (`everyRowWritable`, #247): this read alone
// would let a row deleted or fixed before the write leave the rest written.
async function ownedRows(
  userId: string,
  ids: readonly string[],
  allowFixed: boolean | undefined,
): Promise<readonly StoredRow[] | Refused> {
  const rows = await db
    .select({
      id: events.id,
      fixed: events.fixed,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
    })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.id, [...ids])))
  if (rows.length !== ids.length) return { error: NOT_FOUND }
  if (allowFixed !== true && rows.some((r) => r.fixed)) return { error: FIXED_EVENT_ERROR }
  return rows
}

// Why a guarded delete or edit wrote nothing, from the rows as they read now:
// a row that is gone, one fixed since the first read, or else a plain failure.
async function writeRefusal(
  userId: string,
  ids: readonly string[],
  allowFixed: boolean | undefined,
): Promise<Refused> {
  const rows = await ownedRows(userId, ids, allowFixed)
  return 'error' in rows ? rows : { error: WRITE_FAILED }
}

function revalidateCalendar(): void {
  revalidatePath('/calendar')
  revalidatePath('/events')
}

// The session user's selected rows, as the guard on a delete or edit (#247):
// all of them still the caller's, and unfixed unless the person confirmed.
function writableRows(
  userId: string,
  ids: string[],
  allowFixed: boolean | undefined,
): SQL | undefined {
  return and(
    eq(events.userId, userId),
    inArray(events.id, ids),
    everyRowWritable({ userId, ids, allowFixed: allowFixed === true }),
  )
}

// Why these moves cannot be written, from the rows as they read now; null when
// they can.
async function moveRefusal(
  userId: string,
  moves: readonly EventMove[],
  allowFixed: boolean | undefined,
): Promise<Refused | MovesRetimed | null> {
  const ids = moves.map((m) => m.id)
  const rows = await ownedRows(userId, ids, allowFixed)
  if ('error' in rows) return rows
  const retimed = moves.flatMap(({ id, timeSeen }) => {
    const changed = timeChangedSince(
      timeSeen,
      rows.find((row) => row.id === id)!,
    )
    return changed ? [{ id, current: changed.current }] : []
  })
  const [first] = retimed
  return first ? { error: TIME_CHANGED_ELSEWHERE, current: first.current, retimed } : null
}

/**
 * Moves or resizes events (a drag, a group drag, the toolbar's Move to…) in
 * ONE statement (`moveEventRows`, #176): neon-http has no transactions, and a
 * single statement is all or nothing, so a statement that fails moves no event.
 * A move that names the time it started from (`timeSeen`) moves nothing when
 * the row has another, and the answer names every such row's time. The statement
 * checks ownership, `fixed` and those times again (#247), so a change between
 * the read and the write moves nothing either, and the rows are read once more
 * to say why. A moved start re-arms the reminder, as updateEvent does.
 */
export async function moveEvents(input: unknown): Promise<Result<EventRow[]>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = moveEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { moves, allowFixed } = parsed.data
  const refused = await moveRefusal(userId, moves, allowFixed)
  if (refused) return refused

  const updated = await moveEventRows(db, {
    userId,
    moves,
    now: new Date(),
    allowFixed: allowFixed === true,
  })
  // A row changed since the read: the guarded statement moved none.
  if (updated.length !== moves.length) {
    return (await moveRefusal(userId, moves, allowFixed)) ?? { error: WRITE_FAILED }
  }

  revalidateCalendar()
  logger.info({ userId, count: updated.length }, 'Events moved')
  return { data: updated }
}

/** Deletes the selected events in one statement: all of them, or none (#247). */
export async function deleteEvents(input: unknown): Promise<Result<{ readonly count: number }>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = deleteEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { ids, allowFixed } = parsed.data
  const rows = await ownedRows(userId, ids, allowFixed)
  if ('error' in rows) return rows

  const deleted = await deleteSessions(
    userId,
    ids,
    everyRowWritable({ userId, ids, allowFixed: allowFixed === true }),
  )
  if (deleted.length !== ids.length) return writeRefusal(userId, ids, allowFixed)

  revalidateCalendar()
  logger.info({ userId, count: deleted.length }, 'Events deleted')
  return { data: { count: deleted.length } }
}

/**
 * "All in series": the wrapper over updateSeriesOccurrencesFor
 * (src/server/core/series-edit.ts). `shownSeriesId` is the series the page
 * showed the event in: a save the Undo of a merge got ahead of is refused
 * instead of reaching one of the series that were merged (cybond-specs#57).
 */
export async function updateSeriesOccurrences(
  input: unknown,
  shownSeriesId?: unknown,
): Promise<SeriesEditResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const shown = shownSeriesIdSchema.safeParse(shownSeriesId)
  if (!shown.success) return { error: z.flattenError(shown.error) }
  return updateSeriesOccurrencesFor(userId, input, { shownSeriesId: shown.data })
}

/** "Every <Weekday>": the wrapper over updateSeriesDayFor (src/server/core/series-edit.ts, cybond-specs#46). */
export async function updateSeriesDay(input: unknown): Promise<SeriesDayResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return updateSeriesDayFor(userId, input)
}

/** Applies the same colour / visibility / fixed patch to every selected event, or none (#247). */
export async function editEvents(input: unknown): Promise<Result<EventRow[]>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = editEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { ids, patch, allowFixed } = parsed.data
  const rows = await ownedRows(userId, ids, allowFixed)
  if ('error' in rows) return rows

  const now = new Date()
  const updated = await saveSessionsFor(
    userId,
    {
      ids,
      set: { ...patch, updatedAt: now },
      where: writableRows(userId, ids, allowFixed),
      sent: patch,
    },
    now,
  )
  if (updated.length !== ids.length) return writeRefusal(userId, ids, allowFixed)

  revalidateCalendar()
  logger.info({ userId, count: updated.length }, 'Events edited')
  return { data: updated }
}
