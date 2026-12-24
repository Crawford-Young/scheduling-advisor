// The refusals the userId-parameter core answers and the MCP tools pass on as
// they are (#281). A plain module with no imports, so the core and the tools
// share one string (the core re-exports it) and nothing has to import server
// code to compare against it. The fixed refusals live in `fixed-refusals.ts`.

/** The caller has no such row (or it is someone else's). */
export const NOT_FOUND = 'Not found'
/** The event is all-day, or has no start, so a time-based write cannot place it. */
export const NO_TIME = 'This event has no time'
/** The event's details are no longer what the plan editor read, so its save would undo a change. */
export const PLAN_CHANGED =
  'This plan changed while you were editing. Reload the page to see the latest version.'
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
  "This series changed since you opened it, so your changes weren't saved. Reopen to see the latest."
/**
 * A save that leaves it open which of a day's times a session stands for
 * (cybond-specs#58): several there are Fixed or already begun, and another loses its time.
 */
export const SERIES_TIMES_UNCLEAR =
  "Several sessions on one day are Fixed, checked in or already begun, so it isn't clear which times the others move to. Your changes weren't saved. Change one time at a time."
/** An edit of a series' extra times opened before they changed elsewhere (cybond-specs#58). */
export const SERIES_TIMES_CHANGED =
  "This series changed since you opened it, so your changes weren't saved. Reopen to see the latest times."
