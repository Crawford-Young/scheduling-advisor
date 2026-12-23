import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

/**
 * Date and time guards for a `proposeEvent` proposal (`YYYY-MM-DD`, `HH:mm`).
 * Pure and client-safe: the tool refuses with them in the viewer's zone, and
 * the card checks again in the browser's zone before it creates anything.
 */

const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})$/

// A time on the 24-hour clock: 00:00 to 23:59.
const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/
// An end only: the midnight that closes the day, since 00:00 would not be after the start.
const END_OF_DAY = '24:00'

interface DayParts {
  readonly year: number
  readonly month: number
  readonly day: number
}

/** The calendar fields of a `YYYY-MM-DD` string (`month` 0-based), or null when it is not one. */
export function dayParts(date: string): DayParts | null {
  const match = DATE_PARTS.exec(date)
  if (match === null) return null
  return { year: Number(match[1]), month: Number(match[2]) - 1, day: Number(match[3]) }
}

/** Whether `date` is a `YYYY-MM-DD` day the calendar has: never Feb 30, which `Date` rolls over. */
export function isCalendarDate(date: string): boolean {
  const parts = dayParts(date)
  if (parts === null) return false
  const probe = new Date(Date.UTC(parts.year, parts.month, parts.day))
  return (
    probe.getUTCFullYear() === parts.year &&
    probe.getUTCMonth() === parts.month &&
    probe.getUTCDate() === parts.day
  )
}

/** Whether `time` can start a proposal: 00:00 to 23:59. */
export function isStartTime(time: string): boolean {
  return CLOCK_TIME.test(time)
}

/** Whether `time` can end a proposal: 00:00 to 23:59, or 24:00 for the next midnight. */
export function isEndTime(time: string): boolean {
  return time === END_OF_DAY || CLOCK_TIME.test(time)
}

/** The refusal of a time that is not on the clock. */
export function badTimeMessage(time: string): string {
  return `${time} is not a time of day. Use 00:00 to 23:59, or end "${END_OF_DAY}" for midnight.`
}

/**
 * Whether the wall time `time` on the calendar day `date` names no instant in
 * `timeZone`: the spring clock change skips it, so any instant built for it
 * reads back as another time. Only 00:00 to 23:59 can be skipped: 24:00 is the
 * next midnight, and anything else is not a time at all.
 */
function isSkippedWallTime(timeZone: string, day: DayParts, time: string): boolean {
  if (!CLOCK_TIME.test(time)) return false
  const [hour, minute] = time.split(':').map(Number) as [number, number]
  const instant = wallClockToUtc(timeZone, day.year, day.month, day.day, hour, minute, 0, 0)
  const read = zonedWallClock(timeZone, instant)
  return !(
    read.year === day.year &&
    read.month === day.month &&
    read.day === day.day &&
    read.hour === hour &&
    read.minute === minute
  )
}

export interface ProposalTimes {
  readonly date: string
  readonly start: string
  readonly end: string
  readonly recurrence?: string
}

/**
 * The first of a one-off proposal's start and end that the spring clock change
 * skips in `timeZone`, or null. A recurring proposal is never refused: its series
 * keeps the typed slot and generation puts that day's occurrence past the gap (#628).
 */
export function skippedProposalTime(timeZone: string, proposal: ProposalTimes): string | null {
  if (proposal.recurrence !== undefined) return null
  const day = dayParts(proposal.date)
  if (day === null) return null
  return (
    [proposal.start, proposal.end].find((time) => isSkippedWallTime(timeZone, day, time)) ?? null
  )
}

/** The tool's refusal of a skipped time: what does not exist, and what to do. */
export function skippedTimeMessage(time: string, date: string, timeZone: string): string {
  return `${time} doesn't exist on ${date} in ${timeZone} because the clocks change that night. Pick another time.`
}
