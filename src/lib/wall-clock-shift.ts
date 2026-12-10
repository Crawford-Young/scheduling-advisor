import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

const MS_PER_SECOND = 1000
const MS_PER_MINUTE = 60 * MS_PER_SECOND

// The wall clock of `instant` in `timeZone`, read as if it were UTC: a pure
// calendar-and-time number that two readings can be subtracted on.
function wallClockMs(timeZone: string, instant: Date): number {
  const wc = zonedWallClock(timeZone, instant)
  return Date.UTC(wc.year, wc.month, wc.day, wc.hour, wc.minute, wc.second)
}

/**
 * How far the wall clock in `timeZone` moves from `from` to `to`, in seconds
 * (cybond-specs#26 part 2). A move from Saturday 9:00 to Sunday 9:00 is one day
 * even across a DST change, so "All in series" can shift each occurrence by
 * the same wall-clock amount (Postgres: `(start AT TIME ZONE tz) + interval`).
 */
export function wallClockShiftSeconds(timeZone: string, from: Date, to: Date): number {
  return (wallClockMs(timeZone, to) - wallClockMs(timeZone, from)) / MS_PER_SECOND
}

/**
 * `instant` moved `minutes` on the wall clock in `timeZone` (#474): the
 * instant whose wall clock there reads `minutes` later, resolved the way
 * generation resolves a slot (`wallClockToUtc`). Saturday 06:00 EST plus a day
 * is Sunday 06:00 EDT, 23 real hours later, as an "All in series" move puts
 * the occurrences. No shift is the instant itself.
 */
export function shiftOnWallClock(timeZone: string, instant: Date, minutes: number): Date {
  if (minutes === 0) return instant
  const moved = new Date(
    wallClockMs(timeZone, instant) + minutes * MS_PER_MINUTE + instant.getUTCMilliseconds(),
  )
  return wallClockToUtc(
    timeZone,
    moved.getUTCFullYear(),
    moved.getUTCMonth(),
    moved.getUTCDate(),
    moved.getUTCHours(),
    moved.getUTCMinutes(),
    moved.getUTCSeconds(),
    moved.getUTCMilliseconds(),
  )
}

/** The zone a series with none is moved in, as "All in series" moves it. */
const DEFAULT_SERIES_TIME_ZONE = 'UTC'

/** What `movedSeriesSlot` reads of a series. */
export interface MovedSeries {
  readonly timeZone: string | null
  /** Minutes "All in series" moved the series since Google last wrote it (#474). */
  readonly importOffsetMin: number
}

/**
 * Where a slot in Google's frame (an imported series' EXDATE, or the original
 * start of a cancelled or overridden instance) stands on a series moved in
 * Cybond since: moved by its `importOffsetMin` on its own wall clock, as the
 * move moved its occurrences and its rule. Both the skipped slots (#474) and
 * a later cancellation's or override's match (#496) read it here.
 */
export function movedSeriesSlot(series: MovedSeries, slot: Date): Date {
  return shiftOnWallClock(series.timeZone ?? DEFAULT_SERIES_TIME_ZONE, slot, series.importOffsetMin)
}
