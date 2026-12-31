import type { SentMove } from '@/components/forms/save-on-current-time'
import type { TypedTime } from '@/components/forms/event-form-submit'
import { allDaySpanIn } from '@/lib/all-day-span'
import { localDayDiff } from '@/lib/calendar-shift'
import { browserTimeZone } from '@/lib/profile-hour-window'
import { addCalendarDays, wallClockToUtc, zonedWallClock } from '@/lib/series-generation'
import { currentTimeOf, type EventTime, type RetimedEvent } from '@/lib/time-changed'

// An all-day event is stored as whole days of the zone it was made in. The
// calendar shows it on those same dates in the browser's zone (`allDaySpanIn`):
// every view, form and message works with the shown time, and only what goes to
// the server, or comes back from it, is translated here.

interface TimedRow {
  readonly id: string
  readonly start: string
  readonly end: string
  readonly allDay?: boolean
}

type SendTime<R> = (time: TypedTime, timeSeen: EventTime) => Promise<R>
type SendMoves<R> = (moves: readonly SentMove[]) => Promise<R>

export interface OwnDays<T extends TimedRow> {
  /** The rows as the calendar shows them; one already on its own days is the row itself. */
  readonly rows: readonly T[]
  /** The stored time behind one shown for this event; a time never shown for it, as it is. */
  readonly stored: (id: string, shown: EventTime) => EventTime
  /** `send` naming the stored time as the one seen; the time in a refusal comes back as shown. */
  readonly saving: <R extends object>(id: string, send: SendTime<R>) => SendTime<R>
  /** `saving` for a write that reaches the event's series: whole days go as `inSeries` puts them. */
  readonly savingInSeries: <R extends object>(
    id: string,
    seriesZone: string,
    send: SendTime<R>,
  ) => SendTime<R>
  /**
   * An all-day event's new days as its series takes them. Core shifts the whole
   * series from the stored time to the one sent, so whole days here would add
   * the hours between the two zones. What goes is the stored time, moved by as
   * many days in the series' zone as each end moved here. Any other time stays.
   */
  readonly inSeries: <T extends TypedTime>(
    id: string,
    seriesZone: string,
    time: T,
    seen: EventTime,
  ) => T
  /** The same for a move, whose refusal names a time for each event. */
  readonly moving: <R extends object>(send: SendMoves<R>) => SendMoves<R>
}

/** Whether both cover the same local days; an end at midnight is the day before's. */
function sameDays(start: Date, end: Date, span: { readonly start: Date; readonly end: Date }) {
  const last = new Date(Math.max(start.getTime(), end.getTime() - 1))
  return (
    start.toDateString() === span.start.toDateString() &&
    last.toDateString() === span.end.toDateString()
  )
}

/** `days` calendar days from `iso` at the same wall-clock time in `timeZone`. */
function daysLaterIn(timeZone: string, iso: string, days: number): string {
  // A repeated hour has two readings: a time that stays is the stored one.
  if (days === 0) return iso
  const from = new Date(iso)
  const { year, month, day, hour, minute, second } = zonedWallClock(timeZone, from)
  const to = addCalendarDays(year, month, day, days)
  const ms = from.getUTCMilliseconds()
  return wallClockToUtc(timeZone, to.year, to.month, to.day, hour, minute, second, ms).toISOString()
}

/** Local days between two ends, each on the last day it covers. */
function lastDayDiff(from: string, to: string): number {
  return localDayDiff(new Date(Date.parse(from) - 1), new Date(Date.parse(to) - 1))
}

/** The time as shown here, or null when that is the time itself. */
function shownTime(time: EventTime): EventTime | null {
  if (!time.allDay || time.startAt === null || time.endAt === null) return null
  const start = new Date(time.startAt)
  const end = new Date(time.endAt)
  const span = allDaySpanIn(browserTimeZone(), start, end)
  if (sameDays(start, end, span)) return null
  return { startAt: span.start.toISOString(), endAt: span.end.toISOString(), allDay: true }
}

export function ownDaysOf<T extends TimedRow>(storedRows: readonly T[]): OwnDays<T> {
  const storedBehind = new Map<string, EventTime>()
  const keyOf = (id: string, { startAt, endAt, allDay }: EventTime): string =>
    [id, startAt && Date.parse(startAt), endAt && Date.parse(endAt), allDay].join('|')

  /** Remembers what is stored behind the shown time, the latest for an event that had two. */
  function show(id: string, time: EventTime): EventTime {
    const shown = shownTime(time) ?? time
    storedBehind.set(keyOf(id, shown), time)
    return shown
  }

  const rows = storedRows.map((row) => {
    if (row.allDay !== true) return row
    const time = { startAt: row.start, endAt: row.end, allDay: true }
    const { startAt, endAt } = show(row.id, time)
    return startAt === row.start && endAt === row.end
      ? row
      : { ...row, start: startAt!, end: endAt! }
  })

  const stored = (id: string, shown: EventTime): EventTime =>
    storedBehind.get(keyOf(id, shown)) ?? shown

  const saving: OwnDays<T>['saving'] = (id, send) => async (time, timeSeen) => {
    const result = await send(time, stored(id, timeSeen))
    const current = currentTimeOf(result)
    return current === null ? result : { ...result, current: show(id, current) }
  }

  const inSeries: OwnDays<T>['inSeries'] = (id, seriesZone, time, seen) => {
    const { startAt, endAt, allDay } = time
    const { startAt: seenStart, endAt: seenEnd } = seen
    if (!seen.allDay || !allDay || !startAt || !endAt || !seenStart || !seenEnd) return time
    const from = stored(id, seen)
    const days = localDayDiff(new Date(seenStart), new Date(startAt))
    return {
      ...time,
      startAt: daysLaterIn(seriesZone, from.startAt!, days),
      endAt: daysLaterIn(seriesZone, from.endAt!, lastDayDiff(seenEnd, endAt)),
    }
  }

  return {
    rows,
    stored,
    saving,
    inSeries,
    savingInSeries: (id, seriesZone, send) => (time, seen) =>
      saving(id, (_, timeSeen) => send(inSeries(id, seriesZone, time, seen), timeSeen))(time, seen),
    moving: (send) => async (moves) => {
      const result = await send(
        moves.map((move) =>
          move.timeSeen === undefined
            ? move
            : { ...move, timeSeen: stored(move.id, move.timeSeen) },
        ),
      )
      if (!('retimed' in result)) return result
      const retimed = (result.retimed as readonly RetimedEvent[]).map(({ id, current }) => ({
        id,
        current: show(id, current),
      }))
      return { ...result, retimed }
    },
  }
}
