// The refusals the userId-parameter core answers and the MCP tools pass on as
// they are (#281). A plain module with no imports, so the core and the tools
// share one string (the core re-exports it) and nothing has to import server
// code to compare against it. The fixed refusals live in `fixed-refusals.ts`.

/** The caller has no such row (or it is someone else's). */
export const NOT_FOUND = 'Not found'
/** A save that failed before its write: unlike a failed write, nothing may be stored. */
export const NOTHING_SAVED = 'Nothing was saved. Try again.'
/**
 * What an edit or drag says to `NOT_FOUND`: the row it started from has gone
 * since. It does not say who: it can be this tab's own earlier delete.
 */
export const EVENT_GONE = 'This event has been deleted.'
export const SERIES_GONE = 'This series has been deleted.'
/** What a drag or Move to… of `count` events says when one of them has gone. */
export function movesGoneText(count: number): string {
  return bulkGoneText('moved', count)
}
/** The same for a change to several events at once, which writes all of them or none. */
export function bulkGoneText(undone: 'moved' | 'deleted' | 'changed', count: number): string {
  return count > 1 ? `Nothing was ${undone}: an event has been deleted.` : EVENT_GONE
}
/** The event is all-day, or has no start, so a time-based write cannot place it. */
export const NO_TIME = 'This event has no time'
/** Two changes to one list of details that do not fit in it together. */
export const DETAILS_FULL =
  'The details have changed, and yours no longer fit beside them. Nothing was saved. Open it again.'
/** The event's details are no longer what the plan editor read, so its save would undo a change. */
export const PLAN_CHANGED =
  'This plan changed while you were editing. Reload the page to see the latest version.'
/**
 * The stored check-in is not the one the page shows: a note for a day answer that
 * is gone, or session results for another route than the stored one.
 */
export const CHECK_IN_GONE_ERROR = 'This check-in changed since the page loaded. Reload the page.'
/** A step of the session check-in's save failed, so it may be stored or not. */
export const CHECK_IN_SAVE_FAILED = 'Failed to save check-in'
/** The write of the birth year failed, so it may be stored or not. */
export const BIRTH_YEAR_SAVE_FAILED = 'Failed to save birth year'
/** The same for the goal values a check-in logs. */
export const MEASURES_SAVE_FAILED = 'Failed to save measures'
/**
 * The series was merged into another (cybond-specs#57): it keeps its past
 * events, but every change goes to the series it was merged into.
 */
export const SERIES_MERGED =
  'This series was merged into another. Change the merged series instead.'
/** Google Calendar gives a repeating event one time a day, so a series it keeps takes no other. */
export const SERIES_SLOTS_IMPORTED =
  'This series comes from Google Calendar, which gives a repeating event one time a day. Add the other time as its own series.'
/** An edit that sent no extra times lost to another change of the series' rule (cybond-specs#58). */
export const SERIES_CHANGED =
  "This series changed since you opened it, so your changes weren't saved. Check the form and save again."
const FIXED_IN_THE_WAY_START = "Your changes weren't saved: the Fixed session on "
/**
 * A save that would take a time from a Fixed session while another session of its
 * day goes (cybond-specs#58). `when` is that session's day and time.
 */
export function fixedSessionInTheWay(when: string): string {
  return `${FIXED_IN_THE_WAY_START}${when} is in the way. Unfix it, or change one time at a time.`
}
export function isFixedSessionInTheWay(error: unknown): error is string {
  return typeof error === 'string' && error.startsWith(FIXED_IN_THE_WAY_START)
}
/** An edit of a series' extra times opened before they changed elsewhere (cybond-specs#58). */
export const SERIES_TIMES_CHANGED =
  "This series changed since you opened it, so your changes weren't saved. Check the times and save again."
