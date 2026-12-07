'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, gt, inArray, or, sql, type Column, type SQL } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/report-error'
import {
  deleteEventsSchema,
  editEventsSchema,
  moveEventsSchema,
  SERIES_DAYS_ERROR,
  SERIES_FIXED_ERROR,
  SERIES_UPDATE_ERROR,
  updateSeriesOccurrencesSchema,
} from '@/lib/schemas/event-bulk'
import { shiftSeriesRule } from '@/lib/series-rule-shift'
import { wallClockShiftSeconds } from '@/lib/wall-clock-shift'

// The calendar's multi-select and drag actions (cybond-specs#19). Every export
// is a client-callable POST: identity comes only from auth() inside, and every
// read and write is scoped to the session user. Cy never calls these: its
// tools go through updateEvent/deleteEvent behind refuseFixed.

type EventRow = (typeof events)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
type Result<T> = { data: T } | { error: unknown }

interface StoredRow {
  readonly id: string
  readonly fixed: boolean
  readonly startAt: Date | null
}

const NOT_FOUND = 'Not found'
const FIXED_EVENT_ERROR = 'This event is fixed'
const NOT_IN_SERIES = 'This event is not in a series'
const NO_TIME = 'This event has no time'
const MS_PER_SECOND = 1000

async function sessionUserId(): Promise<string | { error: string }> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Too many requests' }
  return session.user.id
}

// Reads the rows by id AND user. Every id must be the caller's (all or
// nothing), and a fixed row needs `allowFixed`: the person confirmed it.
async function ownedRows(
  userId: string,
  ids: readonly string[],
  allowFixed: boolean | undefined,
): Promise<readonly StoredRow[] | { error: string }> {
  const rows = await db
    .select({ id: events.id, fixed: events.fixed, startAt: events.startAt })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.id, [...ids])))
  if (rows.length !== ids.length) return { error: NOT_FOUND }
  if (allowFixed !== true && rows.some((r) => r.fixed)) return { error: FIXED_EVENT_ERROR }
  return rows
}

// A timestamptz column moved by `shift` seconds on the wall clock in `zone`:
// AT TIME ZONE gives the wall clock, + the shift, back to an instant. 9:00 →
// 10:00 stays 10:00 across DST, and NULL stays NULL.
function wallClockShifted(column: Column, zone: string, shift: number): SQL {
  return sql`((${column} AT TIME ZONE ${zone}) + make_interval(secs => ${shift})) AT TIME ZONE ${zone}`
}

function revalidateCalendar(): void {
  revalidatePath('/calendar')
  revalidatePath('/events')
}

/**
 * Moves or resizes events (a drag, a group drag, the toolbar's Move to…).
 * One update per row (neon-http has no transactions); a moved start re-arms
 * the reminder, as updateEvent does.
 */
export async function moveEvents(input: unknown): Promise<Result<EventRow[]>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = moveEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { moves, allowFixed } = parsed.data
  const rows = await ownedRows(
    userId,
    moves.map((m) => m.id),
    allowFixed,
  )
  if ('error' in rows) return rows

  const updated: EventRow[] = []
  for (const move of moves) {
    const startAt = new Date(move.startAt)
    const current = rows.find((r) => r.id === move.id)
    const values: Partial<EventInsert> = {
      startAt,
      endAt: new Date(move.endAt),
      updatedAt: new Date(),
    }
    if (current?.startAt?.getTime() !== startAt.getTime()) values.reminderSentAt = null
    const [row] = await db
      .update(events)
      .set(values)
      .where(and(eq(events.id, move.id), eq(events.userId, userId)))
      .returning()
    if (!row) return { error: NOT_FOUND }
    updated.push(row)
  }

  revalidateCalendar()
  logger.info({ userId, count: updated.length }, 'Events moved')
  return { data: updated }
}

/** Deletes the selected events in one statement. */
export async function deleteEvents(input: unknown): Promise<Result<{ count: number }>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = deleteEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { ids, allowFixed } = parsed.data
  const rows = await ownedRows(userId, ids, allowFixed)
  if ('error' in rows) return rows

  const deleted = await db
    .delete(events)
    .where(and(eq(events.userId, userId), inArray(events.id, ids)))
    .returning({ id: events.id })

  revalidateCalendar()
  logger.info({ userId, count: deleted.length }, 'Events deleted')
  return { data: { count: deleted.length } }
}

/**
 * "All in series" (cybond-specs#26 part 2): one occurrence's move, resize or
 * edit applied to it AND its series' future pending occurrences (`start_at >
 * now`, not completed), for the session user only; past and completed
 * occurrences and other series are never touched. A new time travels as a
 * wall-clock shift in the series' zone (9:00 → 10:00 stays 10:00 across DST)
 * plus the edited event's new length, in ONE statement (neon-http has no
 * transactions, so one statement is the only all-or-nothing write); a resize
 * with no shift leaves each start as stored. `fields` are written as given, to
 * those rows and to the series row, and a time change moves the series' rule
 * the same way (`shiftSeriesRule`), so occurrences generated later match, and
 * its `startsAt` and `generatedThrough` by the same wall-clock shift, so no
 * slot between the new time and the old mark is lost and a later rule edit is
 * not floored after the first occurrence. A monthly or yearly series moved to
 * another day is refused (`SERIES_DAYS_ERROR`) before anything is written.
 * That series write is one more statement; if it fails after the occurrences
 * moved it is reported and the call says so.
 * Moving a fixed row needs `allowFixed` (a person confirmed it) or
 * `fields.fixed: false`, like `updateEvent`; a fixed occurrence other than the
 * edited one gets its own message. Cy never reaches this file.
 */
export async function updateSeriesOccurrences(input: unknown): Promise<Result<{ count: number }>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = updateSeriesOccurrencesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { eventId, startAt, endAt, allDay, fields = {}, allowFixed } = parsed.data
  const [edited] = await db
    .select({
      seriesId: events.seriesId,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
    })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(1)
  if (!edited) return { error: NOT_FOUND }
  if (edited.seriesId === null) return { error: NOT_IN_SERIES }
  const seriesId = edited.seriesId

  const seriesWhere = and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId))
  const [series] = await db
    .select({
      freq: eventSeries.freq,
      weekdays: eventSeries.weekdays,
      dayOfMonth: eventSeries.dayOfMonth,
      nthOrdinal: eventSeries.nthOrdinal,
      nthWeekday: eventSeries.nthWeekday,
      month: eventSeries.month,
      startMinutes: eventSeries.startMinutes,
      durationMin: eventSeries.durationMin,
      timeZone: eventSeries.timeZone,
      until: eventSeries.until,
    })
    .from(eventSeries)
    .where(seriesWhere)
    .limit(1)
  if (!series) return { error: NOT_FOUND }

  const now = new Date()
  const targets = and(
    eq(events.userId, userId),
    eq(events.seriesId, seriesId),
    or(eq(events.id, eventId), and(eq(events.status, 'pending'), gt(events.startAt, now))),
  )

  let time: Record<string, unknown> = {}
  let rule: Record<string, unknown> = {}
  if (startAt !== undefined && endAt !== undefined) {
    const start = new Date(startAt)
    const end = new Date(endAt)
    const changed =
      start.getTime() !== edited.startAt?.getTime() ||
      end.getTime() !== edited.endAt?.getTime() ||
      (allDay !== undefined && allDay !== edited.allDay)
    if (changed) {
      if (edited.startAt === null) return { error: NO_TIME }
      const zone = series.timeZone ?? 'UTC'
      const shift = wallClockShiftSeconds(zone, edited.startAt, start)
      const length = (end.getTime() - start.getTime()) / MS_PER_SECOND
      const rulePatch = shiftSeriesRule(series, { shiftSeconds: shift, lengthSeconds: length })
      // A monthly or yearly rule cannot follow a move to another day.
      if (rulePatch === null) return { error: SERIES_DAYS_ERROR }
      if (fields.fixed !== false && allowFixed !== true) {
        if (edited.fixed) return { error: FIXED_EVENT_ERROR }
        const fixedRows = await db
          .select({ id: events.id })
          .from(events)
          .where(and(targets, eq(events.fixed, true)))
          .limit(1)
        if (fixedRows.length > 0) return { error: SERIES_FIXED_ERROR }
      }
      if (shift === 0) {
        // A plain resize never rewrites start_at through AT TIME ZONE: Postgres
        // reads an ambiguous fall-back hour as standard time and would move it.
        time = { endAt: sql`${events.startAt} + make_interval(secs => ${length})` }
      } else {
        const newStart = wallClockShifted(events.startAt, zone, shift)
        time = {
          startAt: newStart,
          endAt: sql`${newStart} + make_interval(secs => ${length})`,
          // A moved start re-arms the reminder, as moveEvents and updateEvent do.
          reminderSentAt: null,
        }
      }
      if (allDay !== undefined) time = { ...time, allDay }
      rule = {
        ...rulePatch,
        // The series' first start and its high-water mark move with the
        // occurrences, so generation picks up where they left off.
        ...(shift !== 0
          ? {
              startsAt: wallClockShifted(eventSeries.startsAt, zone, shift),
              generatedThrough: wallClockShifted(eventSeries.generatedThrough, zone, shift),
            }
          : {}),
      }
    }
  }
  const rearm = fields.remindMinutesBefore !== undefined ? { reminderSentAt: null } : {}

  const updated = await db
    .update(events)
    .set({ ...fields, ...time, ...rearm, updatedAt: now })
    .where(targets)
    .returning({ id: events.id })

  const seriesValues = { ...fields, ...rule }
  if (Object.keys(seriesValues).length > 0) {
    try {
      await db
        .update(eventSeries)
        .set({ ...seriesValues, updatedAt: now })
        .where(seriesWhere)
    } catch (err) {
      reportError(err)
      revalidateCalendar()
      return { error: SERIES_UPDATE_ERROR }
    }
  }

  revalidateCalendar()
  logger.info({ userId, seriesId, count: updated.length }, 'Series occurrences updated')
  return { data: { count: updated.length } }
}

/** Applies the same colour / visibility / fixed patch to every selected event. */
export async function editEvents(input: unknown): Promise<Result<EventRow[]>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = editEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { ids, patch, allowFixed } = parsed.data
  const rows = await ownedRows(userId, ids, allowFixed)
  if ('error' in rows) return rows

  const updated = await db
    .update(events)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(events.userId, userId), inArray(events.id, ids)))
    .returning()

  revalidateCalendar()
  logger.info({ userId, count: updated.length }, 'Events edited')
  return { data: updated }
}
