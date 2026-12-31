import { parseWeekParam, weekParamFromDate } from '@/lib/calendar-week-param'

/** The local calendar day a value names, or undefined when it names none. */
function localDayOf(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  return parseWeekParam(raw) ?? parseWeekParam(weekParamFromDate(new Date(raw)))
}

/** The Sunday that starts the week of a valid `YYYY-MM-DD` day. */
function sundayOf(day: string): string {
  const date = new Date(`${day}T00:00:00`)
  date.setDate(date.getDate() - date.getDay())
  return weekParamFromDate(date)
}

/**
 * The Sunday (`YYYY-MM-DD`, local) that starts the week a value names. The
 * model writes days in its own words, so the schedule panel reads every day
 * through here, once: a bare date is that local day, a string that parses is
 * the local day of its instant, and anything else is `now`. Never throws, and
 * what it returns is always a valid day.
 */
export function panelWeekOf(raw: unknown, now: Date = new Date()): string {
  const today = weekParamFromDate(now)
  return parseWeekParam(sundayOf(localDayOf(raw) ?? today)) ?? sundayOf(today)
}
