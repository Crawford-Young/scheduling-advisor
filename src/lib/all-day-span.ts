import { addCalendarDays, wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

// An all-day event is stored as 00:00 to 23:59 where it was made, and that zone
// is not kept with it. In another zone those moments touch one day more than the
// event has, so its days there are worked out here.
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE
// Zones run from 14 hours ahead of UTC to 11 behind, and nearly all from 13:45 to 10, so a
// midnight up to 10:00 UTC belongs to that UTC date and a later one to the next. Kiritimati,
// Midway, Niue and Pago Pago read a day off from another zone. So does a zone exactly 24
// hours from the viewer's (Auckland in summer from Midway, Honolulu from Kiritimati): its
// midnight is also the viewer's own, so nothing tells the two apart.
const LAST_MIDNIGHT_OF_UTC_DATE_MS = 10 * 60 * MS_PER_MINUTE
// A clock change makes a day an hour longer or shorter, and 23:59 is a minute short of one.
const WHOLE_DAYS_SLACK_MS = 61 * MS_PER_MINUTE

export interface AllDaySpan {
  /** The first day's midnight. */
  readonly start: Date
  /** The last day's 23:59. */
  readonly end: Date
}

interface CalendarDate {
  readonly year: number
  /** 0-based. */
  readonly month: number
  readonly day: number
}

/** The date a stored midnight starts, read from its UTC clock: which zone it was in is not known. */
function dateOfMidnight(start: Date): CalendarDate {
  const at = new Date(start.getTime() + MS_PER_DAY - LAST_MIDNIGHT_OF_UTC_DATE_MS - 1)
  return { year: at.getUTCFullYear(), month: at.getUTCMonth(), day: at.getUTCDate() }
}

/**
 * An all-day event as whole days in `timeZone`. One that is as long as whole days
 * (or has no length) keeps the date it starts on and its number of days where it
 * was made. Any other length means the row holds clock times: it starts on the day
 * its start falls on here, and a part of a day counts as a day.
 */
export function allDaySpanIn(timeZone: string, start: Date, end: Date): AllDaySpan {
  const length = end.getTime() - start.getTime()
  const wholeDays = Math.max(1, Math.round(length / MS_PER_DAY))
  const isWholeDays =
    length === 0 || Math.abs(length - wholeDays * MS_PER_DAY) <= WHOLE_DAYS_SLACK_MS
  const days = isWholeDays ? wholeDays : Math.max(1, Math.ceil(length / MS_PER_DAY))

  /** Midnight `later` days after `from`. */
  const midnight = (from: CalendarDate, later: number): Date => {
    const { year, month, day } = addCalendarDays(from.year, from.month, from.day, later)
    return wallClockToUtc(timeZone, year, month, day, 0, 0, 0, 0)
  }
  const dayHere = zonedWallClock(timeZone, start)
  const isMidnightHere = midnight(dayHere, 0).getTime() === start.getTime()
  const first = isWholeDays && !isMidnightHere ? dateOfMidnight(start) : dayHere
  return {
    start: midnight(first, 0),
    end: new Date(midnight(first, days).getTime() - MS_PER_MINUTE),
  }
}

interface TimedEvent {
  readonly startAt: Date
  readonly endAt: Date | null
  readonly allDay: boolean
}

/** The start to print or open for an event in `timeZone`: an all-day one's is its own first day. */
export function startShownIn(timeZone: string, { startAt, endAt, allDay }: TimedEvent): Date {
  return allDay ? allDaySpanIn(timeZone, startAt, endAt ?? startAt).start : startAt
}
