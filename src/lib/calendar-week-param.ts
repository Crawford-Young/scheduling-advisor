const WEEK_PARAM_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * The Sunday that starts the current week — Sunday-first like the calendar
 * library's own week, read with local getters. Local means the zone of
 * whatever runs it: on the server that is the SERVER's zone, so a page that
 * can leave the default week to the browser should (see `parseWeekParam`).
 */
function getCurrentWeekStart(): string {
  const sunday = new Date()
  sunday.setDate(sunday.getDate() - sunday.getDay())
  return weekParamFromDate(sunday)
}

/**
 * Validates the `?week=` URL param: a valid `YYYY-MM-DD` date passes through
 * unchanged (the library snaps any date to its week's Sunday), anything
 * missing or malformed is `undefined`, so the caller can let the browser pick
 * the current week in the viewer's own zone.
 */
export function parseWeekParam(week: string | undefined): string | undefined {
  if (
    week !== undefined &&
    WEEK_PARAM_RE.test(week) &&
    !Number.isNaN(new Date(`${week}T00:00:00`).getTime())
  ) {
    return week
  }
  return undefined
}

/**
 * `parseWeekParam`, falling back to the current week computed HERE — for a
 * server that must know the week to fetch it (the profile week view).
 */
export function resolveWeekStart(week: string | undefined): string {
  return parseWeekParam(week) ?? getCurrentWeekStart()
}

const DATE_PAD_WIDTH = 2

/**
 * Formats a Date as the local-wall-clock YYYY-MM-DD string the calendar's
 * `?week=` param accepts (resolveWeekStart snaps any in-week date to Sunday).
 * Local getters per the local-wall-clock invariant — never ISO substrings.
 */
export function weekParamFromDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(DATE_PAD_WIDTH, '0')
  const day = String(date.getDate()).padStart(DATE_PAD_WIDTH, '0')
  return `${date.getFullYear()}-${month}-${day}`
}
