import { zonedWallClock } from '@/lib/series-generation'

/** The fields of a profile week event the hour window reads. */
export interface HourWindowEvent {
  readonly startAt: Date
  readonly endAt: Date
  readonly allDay?: boolean
}

export interface HourWindow {
  readonly hourStart: number
  readonly hourCount: number
}

// A plain day: what an empty week shows, and the least any week shows.
const DEFAULT_HOUR_START = 8
const DEFAULT_HOUR_END = 18
const HOURS_PER_DAY = 24
const MINUTES_PER_HOUR = 60
const MS_PER_DAY = 86_400_000
const FULL_DAY: HourWindow = { hourStart: 0, hourCount: HOURS_PER_DAY }

/**
 * The zone this runtime renders in. The calendar library places chips with
 * local `Date` getters, so on the client this, not the `tz` cookie, is the
 * zone the rows must cover.
 */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** Days between two zoned calendar dates (Date.UTC as a pure calendar proxy). */
function dayDiff(
  a: { readonly year: number; readonly month: number; readonly day: number },
  b: { readonly year: number; readonly month: number; readonly day: number },
): number {
  return (Date.UTC(b.year, b.month, b.day) - Date.UTC(a.year, a.month, a.day)) / MS_PER_DAY
}

/**
 * The grid rows `/u/[username]` draws: 8am to 6pm, widened to every timed
 * event's hours in the viewer's zone, or the whole day once an event runs
 * past midnight. All-day events sit in their own row and don't count. The
 * zone is explicit; the client passes the browser's, which is where the
 * library draws the chips.
 */
export function profileHourWindow(
  events: readonly HourWindowEvent[],
  timeZone: string,
): HourWindow {
  let start = DEFAULT_HOUR_START
  let end = DEFAULT_HOUR_END
  for (const event of events) {
    if (event.allDay === true) continue
    const from = zonedWallClock(timeZone, event.startAt)
    const to = zonedWallClock(timeZone, event.endAt)
    const days = dayDiff(from, to)
    const endsAtNextMidnight = days === 1 && to.hour === 0 && to.minute === 0
    if (days > 0 && !endsAtNextMidnight) return FULL_DAY
    start = Math.min(start, from.hour)
    const endHour = endsAtNextMidnight
      ? HOURS_PER_DAY
      : Math.ceil(to.hour + to.minute / MINUTES_PER_HOUR)
    end = Math.max(end, endHour)
  }
  return { hourStart: start, hourCount: end - start }
}
