import { wallClockSlotStart } from '@/components/forms/event-form-submit'
import type { DayEvent } from '@/components/chat/day-proposal-preview'
import type { DayLookup } from '@/components/chat/use-day-events'
import { localDayRange } from '@/lib/chat/day-range'
import { overlapsFixed, type ProposalSlot } from '@/lib/chat/overlaps-fixed'
import { computeUntilFromCount } from '@/lib/chat/proposal-until'
import { WEEKDAY_ORDER, type DayOfWeek, type RecurrenceFrequency } from '@/lib/chat/weekdays'
import { localEndOfDay } from '@/lib/local-end-of-day'
import { MINUTES_PER_HOUR } from '@/lib/series-generation'

// What the event and habit proposal cards both need to word a proposal and to
// turn it into `createSeries` input: local wall-clock maths only (never a date
// read out of a UTC string).

// Smallest run of consecutive weekdays rendered as a "First–Last" range rather
// than a middot-joined list.
const MIN_RANGE_LENGTH = 3

/** Shown while the week's lookup is pending. */
export const CHECKING_WEEK_TEXT = 'Checking your week…'

/** Human weekday summary: contiguous runs collapse to `Mon–Fri`, else `Mon · Fri`. */
export function formatWeekdays(days: readonly DayOfWeek[]): string {
  const sorted = [...days].sort((a, b) => WEEKDAY_ORDER.indexOf(a) - WEEKDAY_ORDER.indexOf(b))
  const indices = sorted.map((d) => WEEKDAY_ORDER.indexOf(d))
  const contiguous =
    sorted.length >= MIN_RANGE_LENGTH &&
    indices.every((n, i) => i === 0 || n === indices[i - 1]! + 1)
  if (contiguous) return `${sorted[0]}–${sorted[sorted.length - 1]}`
  return sorted.join(' · ')
}

/** Local Date from a 'YYYY-MM-DD' date + 'HH:MM' time (wall-clock, host TZ). */
export function localDateTime(date: string, time: string): Date {
  const [y, mo, d] = date.split('-').map(Number)
  const [h, min] = time.split(':').map(Number)
  return new Date(y!, mo! - 1, d!, h!, min!)
}

/** Minutes since local midnight from an 'HH:MM' time string. */
export function minutesSinceMidnight(time: string): number {
  const [h, min] = time.split(':').map(Number)
  return h! * MINUTES_PER_HOUR + min!
}

/** The slot fields `createSeries` takes, for a first occurrence typed as `date` + `start`. */
export interface SeriesSlotFields {
  readonly startMinutes: number
  readonly durationMin: number
  readonly timeZone: string
  readonly anchorStartAt: string
}

export function seriesSlotFields(
  date: string,
  start: string,
  durationMin: number,
): SeriesSlotFields {
  const startMinutes = minutesSinceMidnight(start)
  // A time typed in a spring-forward gap builds past it, so the instant no longer
  // reads as typed (#628): anchor where generation puts the slot, as the dialog does.
  const anchorStart = localDateTime(date, start)
  const anchorInstant = anchorStart.toISOString()
  const inGap =
    anchorStart.getHours() * MINUTES_PER_HOUR + anchorStart.getMinutes() !== startMinutes
  return {
    startMinutes,
    durationMin,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    anchorStartAt: inGap
      ? wallClockSlotStart(anchorInstant, { startMinutes, durationMin })
      : anchorInstant,
  }
}

/** When the series ends for a count in the frequency's own unit; null when it has none. */
export function seriesUntil(
  date: string,
  freq: RecurrenceFrequency,
  count: number | undefined,
): Date | null {
  return count === undefined ? null : localEndOfDay(computeUntilFromCount(date, freq, count))
}

/** `This overlaps a fixed event: Work.` — names every overlapped fixed event; null for none. */
export function fixedWarning(overlaps: readonly DayEvent[]): string | null {
  if (overlaps.length === 0) return null
  const names = overlaps.map((event) => event.title).join(', ')
  return overlaps.length === 1
    ? `This overlaps a fixed event: ${names}.`
    : `This overlaps fixed events: ${names}.`
}

/** The fixed events any session of the first week meets, each title once. */
export function weekWarning(sessions: readonly ProposalSlot[], lookup: DayLookup): string | null {
  if (lookup.status !== 'ready') return null
  const met = sessions.flatMap((session) =>
    overlapsFixed(session, lookup.events, localDayRange(session.date)),
  )
  return fixedWarning([...new Map(met.map((event) => [event.title, event])).values()])
}
