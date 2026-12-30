/** From a date and a wall-clock time in a named zone to the instant: the way back of days.ts. */

import { zonedTime } from './days'

const MINUTE_MS = 60_000
const MINUTES_PER_HOUR = 60
const DAY_MS = 86_400_000

/** What a clock in the zone shows at an instant, written as if it were UTC. */
function wallClock(at: number, timeZone: string): number {
  const { date, hour, minute } = zonedTime(at, timeZone)
  return Date.parse(date) + (hour * MINUTES_PER_HOUR + minute) * MINUTE_MS
}

export function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS
}

/**
 * The instant a clock in the zone shows that time on that date. A time shown twice is the first
 * of the two; one the clocks skip is that much later, so a day without midnight starts on itself.
 */
export function instantAt(date: string, hour: number, minute: number, timeZone: string): Date {
  const wanted = Date.parse(date) + (hour * MINUTES_PER_HOUR + minute) * MINUTE_MS
  const offset = (at: number): number => wallClock(at, timeZone) - at
  // The offsets a day either side: a clock change near the time lies between them.
  const before = wanted - offset(wanted - DAY_MS)
  const after = wanted - offset(wanted + DAY_MS)
  const shown = [before, after].filter((at) => wallClock(at, timeZone) === wanted)
  return new Date(shown.length > 0 ? Math.min(...shown) : before)
}
