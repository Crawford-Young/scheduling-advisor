import type { DayEvent } from '@/components/chat/day-proposal-preview'
import type { DayRange } from '@/lib/chat/day-range'

/** A proposal's slot: a local `YYYY-MM-DD` day and local `HH:MM` start/end. */
export interface ProposalSlot {
  readonly date: string
  readonly start: string
  readonly end: string
}

/** Local instant from a `YYYY-MM-DD` day and an `HH:MM` time (wall clock, host zone). */
function localInstant(date: string, time: string): number {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return new Date(year!, month! - 1, day!, hour!, minute!).getTime()
}

/**
 * The fixed events among `dayEvents` that a proposal overlaps (cybond-specs#9),
 * in input order. Pure. `range` is the proposal day's local range — the same
 * one the events were looked up with (`localDayRange`). Timed events overlap on
 * half-open intervals, so an event ending exactly when the proposal starts (or
 * starting when it ends) does not overlap, and one that began the previous
 * evening counts while it runs. An all-day fixed event overlaps everything on
 * the day when it overlaps any part of the range. `instantOf` reads the slot's
 * wall clock: the host's zone, or the one the server is given.
 */
export function overlapsFixed(
  proposal: ProposalSlot,
  dayEvents: readonly DayEvent[],
  range: DayRange,
  instantOf: (date: string, time: string) => number = localInstant,
): readonly DayEvent[] {
  const start = instantOf(proposal.date, proposal.start)
  const end = instantOf(proposal.date, proposal.end)
  const dayStart = Date.parse(range.dayStart)
  const dayEnd = Date.parse(range.dayEnd)

  return dayEvents.filter((event) => {
    if (!event.fixed) return false
    const eventStart = Date.parse(event.start)
    const eventEnd = Date.parse(event.end)
    if (event.allDay) return eventStart < dayEnd && dayStart < eventEnd
    return start < eventEnd && eventStart < end
  })
}

/** `This overlaps a fixed event: Work.` — names every overlapped fixed event; null for none. */
export function fixedWarning(overlaps: readonly DayEvent[]): string | null {
  if (overlaps.length === 0) return null
  const names = overlaps.map((event) => event.title).join(', ')
  return overlaps.length === 1
    ? `This overlaps a fixed event: ${names}.`
    : `This overlaps fixed events: ${names}.`
}

/** The same for a week of sessions: an event met on several days is named once. */
export function fixedWarningOnce(overlaps: readonly DayEvent[]): string | null {
  return fixedWarning([...new Map(overlaps.map((event) => [event.title, event])).values()])
}
