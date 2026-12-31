// Whole-day shifts on the LOCAL wall clock (the library's convention, see the
// local-wall-clock invariant in docs/agents/calendar.md): 09:00 stays 09:00
// across a DST change. Client-side only; the server's zone is UTC.

const MS_PER_DAY = 86_400_000
const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 1440
// The rows a drag drops on (the library's SLOT_MINS).
const GRID_ROW_MINUTES = 15

/** When an event is, as the calendar draws it. */
export interface DrawnTime {
  readonly startAt: string
  readonly endAt: string
  readonly allDay?: boolean
}

/** The start and end a move writes. */
export type MovedTime = Pick<DrawnTime, 'startAt' | 'endAt'>

/** The instant `days` local calendar days from `iso`, same local time, as ISO. */
export function shiftLocalDays(iso: string, days: number): string {
  const date = new Date(iso)
  // Setting even the same day turns the repeated hour's second pass into its first.
  if (days !== 0) date.setDate(date.getDate() + days)
  return date.toISOString()
}

/** Local calendar days from `from` to `to` (negative when `to` is earlier). */
export function localDayDiff(from: Date, to: Date): number {
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())
  const b = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate())
  return Math.round((b - a) / MS_PER_DAY)
}

function clockMinutes(iso: string): number {
  const date = new Date(iso)
  return date.getHours() * MINUTES_PER_HOUR + date.getMinutes()
}

function sameClock(a: string, b: string): boolean {
  return clockMinutes(a) === clockMinutes(b)
}

/**
 * An event `days` local calendar days on, at the same local start and end. When
 * the clocks change so that one of the two doesn't exist there, or the end would
 * no longer come after the start, it keeps its length from the new start instead.
 */
export function shiftEventDays({ startAt, endAt, allDay }: DrawnTime, days: number): MovedTime {
  const moved = { startAt: shiftLocalDays(startAt, days), endAt: shiftLocalDays(endAt, days) }
  const start = Date.parse(moved.startAt)
  const fits =
    sameClock(startAt, moved.startAt) &&
    sameClock(endAt, moved.endAt) &&
    Date.parse(moved.endAt) > start
  if (allDay === true || fits) return moved
  const length = Date.parse(endAt) - Date.parse(startAt)
  return { startAt: moved.startAt, endAt: new Date(start + length).toISOString() }
}

/**
 * Where a drag puts an event it did not move up or down. The library drops a chip
 * at the top of its row and moves the rest of a selection by as much, so a 9:10
 * event dragged sideways reads 9:00 and a selected 12:00 one 11:50. A start that
 * is earlier by less than a row means the chip stayed in its row: the event keeps
 * its own times on the new day. Every other drop, a resize too, is as reported.
 */
export function dropKeepingClock(before: DrawnTime, dropped: MovedTime): MovedTime {
  const resized = Date.parse(dropped.endAt) === Date.parse(before.endAt)
  const lost =
    (clockMinutes(before.startAt) - clockMinutes(dropped.startAt) + MINUTES_PER_DAY) %
    MINUTES_PER_DAY
  if (resized || lost === 0 || lost >= GRID_ROW_MINUTES) return dropped
  // The lost minutes can have carried an event just after midnight into the day before.
  const start = new Date(dropped.startAt)
  start.setMinutes(start.getMinutes() + lost)
  return shiftEventDays(before, localDayDiff(new Date(before.startAt), start))
}
