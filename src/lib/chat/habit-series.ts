import type { HabitProposal, HabitProposalSession } from '@/lib/chat/habit-proposal'
import {
  minutesSinceMidnight,
  seriesSlotFields,
  seriesUntil,
  type SeriesSlotFields,
} from '@/lib/chat/proposal-series'
import { WEEKDAY_ORDER } from '@/lib/chat/weekdays'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'

interface HabitDayVariant {
  readonly weekday: number
  readonly title?: string
  readonly startMinutes?: number
  readonly durationMin?: number
  readonly details?: readonly DetailBlock[]
}

export interface HabitSeriesInput extends SeriesSlotFields {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly tracked: true
  readonly weeklyTarget: number
  readonly freq: 'weekly'
  readonly weekdays: readonly number[]
  readonly details?: readonly DetailBlock[]
  readonly dayVariants?: readonly HabitDayVariant[]
  readonly detailsFollowSetting: boolean
  readonly until: Date | null
}

function weekdayOf(session: HabitProposalSession): number {
  return WEEKDAY_ORDER.indexOf(session.day)
}

/** What `session` does differently from the first one, or null when nothing. */
function dayVariant(
  session: HabitProposalSession,
  base: HabitProposalSession,
): HabitDayVariant | null {
  const details = session.details ?? []
  const differs = {
    // The series keeps the habit's title, so a session's own always goes with its day.
    ...(session.title !== undefined && { title: session.title }),
    ...(session.start !== base.start && { startMinutes: minutesSinceMidnight(session.start) }),
    ...(session.minutes !== base.minutes && { durationMin: session.minutes }),
    // An empty list says "none": a day that leaves the key out gets the first day's blocks.
    ...(JSON.stringify(details) !== JSON.stringify(base.details ?? []) && { details }),
  }
  return Object.keys(differs).length === 0 ? null : { weekday: weekdayOf(session), ...differs }
}

/**
 * The tracked series the habit becomes. No `visibility`: the action falls back
 * to the account default, and it does the same for the blocks unless their
 * sharing was asked for. In one time zone the same proposal and id always give
 * the same input, which is what lets the server answer a repeated Confirm with
 * the stored series. After a move to another zone a repeat is refused instead;
 * it never makes a second habit.
 */
export function habitSeriesInput(
  proposal: HabitProposal,
  id: string,
  timeZone: string,
): HabitSeriesInput {
  const { title, description, weeks, weeklyTarget, sharingAsked, sessions } = proposal
  const base = sessions[0]!
  const variants = sessions
    .map((session) => dayVariant(session, base))
    .filter((variant) => variant !== null)
    .sort((a, b) => a.weekday - b.weekday)
  return {
    id,
    title,
    ...(description !== undefined && { description }),
    tracked: true,
    weeklyTarget,
    freq: 'weekly',
    weekdays: sessions.map(weekdayOf).sort((a, b) => a - b),
    ...(base.details !== undefined && { details: base.details }),
    ...(variants.length > 0 && { dayVariants: variants }),
    detailsFollowSetting: !sharingAsked,
    ...seriesSlotFields(base.date, base.start, base.minutes, timeZone),
    until: seriesUntil(base.date, 'weekly', weeks, timeZone),
  }
}
