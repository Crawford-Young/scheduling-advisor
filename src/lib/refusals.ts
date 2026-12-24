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
