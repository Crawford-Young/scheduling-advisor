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
 * The events among `dayEvents` that a proposal overlaps, in input order. Pure.
 * `range` is the proposal day's local range (`localDayRange`). Timed events
 * overlap on half-open intervals, so an event ending exactly when the proposal
 * starts (or starting when it ends) does not overlap, and one that began the
 * previous evening counts while it runs. An all-day event counts only when it is
 * fixed; it then overlaps everything on the day when it overlaps any part of
 * the range.
 */
export function overlapsSlot(
  proposal: ProposalSlot,
  dayEvents: readonly DayEvent[],
  range: DayRange,
): readonly DayEvent[] {
  const start = localInstant(proposal.date, proposal.start)
  const end = localInstant(proposal.date, proposal.end)
  const dayStart = Date.parse(range.dayStart)
  const dayEnd = Date.parse(range.dayEnd)

  return dayEvents.filter((event) => {
    const eventStart = Date.parse(event.start)
    const eventEnd = Date.parse(event.end)
    if (event.allDay) return event.fixed && eventStart < dayEnd && dayStart < eventEnd
    return start < eventEnd && eventStart < end
  })
}

/** The fixed ones among them (cybond-specs#9), which the proposal card warns about. */
export function overlapsFixed(
  proposal: ProposalSlot,
  dayEvents: readonly DayEvent[],
  range: DayRange,
): readonly DayEvent[] {
  return overlapsSlot(proposal, dayEvents, range).filter((event) => event.fixed)
}
