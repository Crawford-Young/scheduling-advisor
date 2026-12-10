import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, gt, notExists, or, sql, type Column, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import {
  SERIES_DAYS_ERROR,
  SERIES_FIXED_ERROR,
  SERIES_UPDATE_ERROR,
  updateSeriesOccurrencesSchema,
} from '@/lib/schemas/event-bulk'
import { shiftSeriesRule } from '@/lib/series-rule-shift'
import { wallClockShiftSeconds } from '@/lib/wall-clock-shift'
import type { WriteOptions } from '@/server/core/events'

// The "All in series" occurrence edit core (cybond-specs#37,
// docs/agents/mcp-core.md). A PLAIN module, never 'use server' and never
// client-reachable: it takes the caller's `userId` as an argument, so it must
// only be called with an id already derived from a verified identity
// (`auth()` in the wrapper in src/server/actions/event-bulk.ts). Every read
// and write is scoped to that id. tests/unit/server-core-boundary.test.ts
// enforces the boundary.

export type SeriesEditResult = { data: { count: number } } | { error: unknown }

export const NOT_FOUND = 'Not found'
export const FIXED_EVENT_ERROR = 'This event is fixed'
export const NOT_IN_SERIES = 'This event is not in a series'
export const NO_TIME = 'This event has no time'
const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60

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
 * "All in series" (cybond-specs#26 part 2): one occurrence's move, resize or
 * edit applied to it AND its series' future pending occurrences (`start_at >
 * now`, not completed), for the session user only; past and completed
 * occurrences and other series are never touched. A new time travels as a
 * wall-clock shift in the series' zone (9:00 → 10:00 stays 10:00 across DST)
 * plus the edited event's new wall-clock length in that zone (#393: each end
 * is the row's wall-clock start plus shift plus length), in ONE statement (neon-http has no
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
 * edited one gets its own message. Cy never reaches this path.
 * That guard is a read before the write and only covers a move. With
 * `unlessFixed` each UPDATE is itself conditional on no row of the series
 * being fixed, whatever the change: the series row, or any occurrence,
 * whatever its status or time (a check-in can complete a fixed upcoming one).
 * A refusal by the occurrences' UPDATE writes nothing. The series row's
 * UPDATE carries the same condition; when a row was fixed between the two it
 * writes nothing either, and the call answers `SERIES_UPDATE_ERROR`, because
 * the occurrences did change.
 */
export async function updateSeriesOccurrencesFor(
  userId: string,
  input: unknown,
  options: WriteOptions = {},
): Promise<SeriesEditResult> {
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
      // The new length as shown in the series' zone (#393), so every row
      // ends at the same wall-clock time on a DST night too. An end in a
      // repeated hour can read at or before its start; that keeps real time.
      const wallLength = wallClockShiftSeconds(zone, start, end)
      const length = wallLength > 0 ? wallLength : (end.getTime() - start.getTime()) / MS_PER_SECOND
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
        // The end is the start's wall clock plus the length, on the wall clock.
        time = { endAt: wallClockShifted(events.startAt, zone, length) }
      } else {
        const newStart = wallClockShifted(events.startAt, zone, shift)
        const wallEnd = wallClockShifted(events.startAt, zone, shift + length)
        time = {
          startAt: newStart,
          // A new start in a spring-forward's skipped hour resolves an hour
          // later, at or past the wall-clock end: that row keeps the length as
          // real time, like generation's `slotEnd`.
          endAt: sql`CASE WHEN ${wallEnd} > ${newStart} THEN ${wallEnd} ELSE ${newStart} + make_interval(secs => ${length}) END`,
          // A moved start re-arms the reminder, as moveEvents and updateEvent do.
          reminderSentAt: null,
        }
      }
      if (allDay !== undefined) time = { ...time, allDay }
      rule = {
        ...rulePatch,
        // The series' first start and its high-water mark move with the
        // occurrences, so generation picks up where they left off. Google's
        // skipped slots follow by the offset, in minutes as the rule rounds
        // them (#474, `importedSkipSlots`); a sync from Google sets it to 0.
        ...(shift !== 0
          ? {
              startsAt: wallClockShifted(eventSeries.startsAt, zone, shift),
              generatedThrough: wallClockShifted(eventSeries.generatedThrough, zone, shift),
              importOffsetMin: sql`${eventSeries.importOffsetMin} + ${Math.round(shift / SECONDS_PER_MINUTE)}`,
            }
          : {}),
      }
    }
  }
  const rearm = fields.remindMinutesBefore !== undefined ? { reminderSentAt: null } : {}

  const guarded = options.unlessFixed === true
  let writable = targets
  let seriesWritable = seriesWhere
  if (guarded) {
    const noFixedSeries = notExists(
      db
        .select({ id: eventSeries.id })
        .from(eventSeries)
        .where(and(seriesWhere, eq(eventSeries.fixed, true))),
    )
    // Any occurrence of the series, whatever its status or time.
    const noFixedOccurrence = notExists(
      db
        .select({ id: events.id })
        .from(events)
        .where(
          and(eq(events.userId, userId), eq(events.seriesId, seriesId), eq(events.fixed, true)),
        ),
    )
    // Each row's own `fixed = false` is what a concurrent fix is re-checked
    // against; the subqueries make each statement all or nothing.
    writable = and(targets, eq(events.fixed, false), noFixedSeries, noFixedOccurrence)
    seriesWritable = and(seriesWhere, eq(eventSeries.fixed, false), noFixedOccurrence)
  }
  const updated = await db
    .update(events)
    .set({ ...fields, ...time, ...rearm, updatedAt: now })
    .where(writable)
    .returning({ id: events.id })
  // The edited row was read above and is always a target, so with the
  // condition on, nothing written means the condition refused.
  if (guarded && updated.length === 0) return { error: FIXED_EVENT_ERROR }

  const seriesValues = { ...fields, ...rule }
  if (Object.keys(seriesValues).length > 0) {
    try {
      const write = db.update(eventSeries).set({ ...seriesValues, updatedAt: now })
      if (guarded) {
        const written = await write.where(seriesWritable).returning({ id: eventSeries.id })
        // A row of the series was fixed after the occurrences changed.
        if (written.length === 0) {
          revalidateCalendar()
          return { error: SERIES_UPDATE_ERROR }
        }
      } else {
        await write.where(seriesWritable)
      }
    } catch (err) {
      // The name only: a driver error holds the statement and its bound values, the title included.
      logger.error(
        { userId, seriesId, errorName: errorName(err) },
        'Series row update failed after its occurrences changed',
      )
      revalidateCalendar()
      return { error: SERIES_UPDATE_ERROR }
    }
  }

  revalidateCalendar()
  logger.info({ userId, seriesId, count: updated.length }, 'Series occurrences updated')
  return { data: { count: updated.length } }
}
