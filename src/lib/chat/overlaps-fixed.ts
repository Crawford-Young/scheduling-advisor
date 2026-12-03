import type { DayEvent } from '@/components/chat/day-proposal-preview'

/** A proposal's slot: a local `YYYY-MM-DD` day and local `HH:MM` start/end. */
export interface ProposalSlot {
  readonly date: string
  readonly start: string
  readonly end: string
}

// Day keys compare local calendar days as one number: yyyymmdd.
const YEAR_KEY = 10000
const MONTH_KEY = 100

/** Local instant from a `YYYY-MM-DD` day and an `HH:MM` time (wall clock, host zone). */
function localInstant(date: string, time: string): number {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return new Date(year!, month! - 1, day!, hour!, minute!).getTime()
}

/** The LOCAL calendar day of an instant (local getters, never ISO substrings). */
function localDayKey(date: Date): number {
  return date.getFullYear() * YEAR_KEY + (date.getMonth() + 1) * MONTH_KEY + date.getDate()
}

function proposalDayKey(date: string): number {
  const [year, month, day] = date.split('-').map(Number)
  return year! * YEAR_KEY + month! * MONTH_KEY + day!
}

/**
 * The fixed events among `dayEvents` that a proposal overlaps (cybond-specs#9),
 * in input order. Pure. Timed events overlap on half-open intervals, so an
 * event ending exactly when the proposal starts (or starting when it ends)
 * does not overlap. An all-day fixed event overlaps everything on each local
 * day it covers. Days follow the local-wall-clock invariant.
 */
export function overlapsFixed(
  proposal: ProposalSlot,
  dayEvents: readonly DayEvent[],
): readonly DayEvent[] {
  const start = localInstant(proposal.date, proposal.start)
  const end = localInstant(proposal.date, proposal.end)
  const day = proposalDayKey(proposal.date)

  return dayEvents.filter((event) => {
    if (!event.fixed) return false
    const eventStart = new Date(event.start)
    const eventEnd = new Date(event.end)
    if (event.allDay) {
      return localDayKey(eventStart) <= day && day <= localDayKey(eventEnd)
    }
    return start < eventEnd.getTime() && eventStart.getTime() < end
  })
}
