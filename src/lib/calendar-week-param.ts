import type { CalendarDay } from '@/lib/weekly-fit'
import { addCalendarDays, localWeekday, zonedWallClock } from '@/lib/series-generation'

const DATE_PAD_WIDTH = 2
const WEEK_PARAM_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Validates a calendar date URL param (`?date=`, or the legacy `?week=`): a
 * valid `YYYY-MM-DD` date passes through unchanged (what it names depends on
 * the view, see `weekParamFromDate`), anything missing or malformed is
 * `undefined`, so the caller can let the browser pick today in the viewer's
 * own zone.
 */
export function parseWeekParam(week: string | undefined): string | undefined {
  if (week === undefined || !WEEK_PARAM_RE.test(week)) return undefined
  // A day that does not exist (Feb 30) rolls over to a later date instead of
  // failing, so the date must format back to the same string.
  const parsed = new Date(`${week}T00:00:00`)
  if (Number.isNaN(parsed.getTime()) || weekParamFromDate(parsed) !== week) return undefined
  return week
}

function pad(n: number): string {
  return String(n).padStart(DATE_PAD_WIDTH, '0')
}

/** `YYYY-MM-DD` of the Sunday that starts the Sunday–Saturday week holding a calendar day. */
function sundayOf(day: CalendarDay): string {
  const sunday = addCalendarDays(
    day.year,
    day.month,
    day.day,
    -localWeekday(day.year, day.month, day.day),
  )
  return `${sunday.year}-${pad(sunday.month + 1)}-${pad(sunday.day)}`
}

/**
 * The week start (a Sunday, `YYYY-MM-DD`) a server must know to fetch a week,
 * in the VIEWER's `timeZone` (the `tz` cookie, #85; the server's own zone is
 * UTC on the host and nobody's wall clock). A valid `?week=` date is normalised
 * to its week's Sunday; anything missing or malformed falls back to the week
 * holding `now` in that zone. Used by the profile week view.
 */
export function resolveWeekStart(
  week: string | undefined,
  timeZone: string,
  now: Date = new Date(),
): string {
  const valid = parseWeekParam(week)
  if (valid !== undefined) {
    const [year, month, day] = valid.split('-').map(Number)
    return sundayOf({ year: year!, month: month! - 1, day: day! })
  }
  return sundayOf(zonedWallClock(timeZone, now))
}

/**
 * Formats a Date as a local-wall-clock YYYY-MM-DD string, the shape of the
 * calendar's `?date=` and of the legacy `?week=`. What `?date=` names depends
 * on the view (`urlDate` in `@/lib/calendar-view`, #754): the day shown in
 * Day, the middle day in 3 days, the rolling window's first day in Week, a
 * day of the month in Month; a date with no `?view=` names the day to show.
 * Local getters per the local-wall-clock invariant — never ISO substrings.
 */
export function weekParamFromDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
