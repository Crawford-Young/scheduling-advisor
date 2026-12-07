import { zonedWallClock } from '@/lib/series-generation'

const MS_PER_SECOND = 1000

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
