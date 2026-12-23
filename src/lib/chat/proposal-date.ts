import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

/**
 * Date and time guards for a `proposeEvent` proposal (`YYYY-MM-DD`, `HH:mm`).
 * Pure and client-safe: the tool refuses with them in the viewer's zone, and
 * the card checks again in the browser's zone before it creates anything.
 */

const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})$/

interface DayParts {
  readonly year: number
  readonly month: number
  readonly day: number
}

function dayParts(date: string): DayParts | null {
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

/**
 * Whether the wall time `time` on the calendar day `date` names no instant in
 * `timeZone`: the spring clock change skips it, so any instant built for it
 * reads back as another time.
 */
function isSkippedWallTime(timeZone: string, day: DayParts, time: string): boolean {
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
