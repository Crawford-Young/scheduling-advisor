import type { ProposalSlot } from '@/lib/chat/overlaps-fixed'
import { addLocalDays, formatLocalDate, parseLocalDate } from '@/lib/chat/proposal-until'
import { WEEKDAY_ORDER, type DayOfWeek, type RecurrenceFrequency } from '@/lib/chat/weekdays'

// The first week of a repeating proposal, on local calendar days. Pure and
// client-safe: no server, db or auth import.

const DAYS_PER_WEEK = 7
/** From this many sessions on, a card reads and shows the whole week; one is seen on its own day. */
export const MIN_WEEK_SESSIONS = 2

/** The seven local days (`YYYY-MM-DD`) from `date` on, in order. */
export function firstWeekDates(date: string): readonly string[] {
  const first = parseLocalDate(date)
  return Array.from({ length: DAYS_PER_WEEK }, (_, index) =>
    formatLocalDate(addLocalDays(first, index)),
  )
}

/** The weekday of a local `YYYY-MM-DD` day. */
export function localDayOfWeek(date: string): DayOfWeek {
  return WEEKDAY_ORDER[parseLocalDate(date).getDay()]!
}

/** The weekdays a weekly proposal repeats on: those it lists, else its own day's. */
export function weeklyRepeatDays(
  recurrenceDays: readonly DayOfWeek[] | undefined,
  date: string,
): readonly DayOfWeek[] {
  return recurrenceDays && recurrenceDays.length > 0 ? recurrenceDays : [localDayOfWeek(date)]
}

export interface FirstWeekInput extends ProposalSlot {
  readonly recurrence?: RecurrenceFrequency
  readonly recurrenceDays?: readonly DayOfWeek[]
  /** In the frequency's own unit: days for daily, weeks for weekly. */
  readonly recurrenceCount?: number
}

function slotDates({
  date,
  recurrence,
  recurrenceDays,
  recurrenceCount,
}: FirstWeekInput): readonly string[] {
  if (recurrence === 'daily') return firstWeekDates(date).slice(0, recurrenceCount)
  if (recurrence === 'weekly') {
    const days = weeklyRepeatDays(recurrenceDays, date)
    return firstWeekDates(date).filter((day) => days.includes(localDayOfWeek(day)))
  }
  return [date]
}

/**
 * The slots a `proposeEvent` proposal creates in the seven local days from its
 * date on, in date order: the same ones `createSeries` makes from the event
 * card's input, except that it leaves out one already started at Confirm. A
 * weekly count is in weeks, so it never trims the first one.
 */
export function firstWeekSlots(input: FirstWeekInput): readonly ProposalSlot[] {
  const { start, end } = input
  return slotDates(input).map((date) => ({ date, start, end }))
}
