import { computeUntilFromCount } from '@/lib/chat/proposal-until'
import { WEEKDAY_ORDER, type DayOfWeek, type RecurrenceFrequency } from '@/lib/chat/weekdays'
import { friendlyDay } from '@/lib/friendly-day'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import {
  MINUTES_PER_HOUR,
  localWeekday,
  wallClockToUtc,
  zonedWallClock,
} from '@/lib/series-generation'
import { clockTime } from '@/lib/time-of-day'

// What a proposed event or habit needs to be worded and saved: the website's
// cards call it with the browser's zone, the app's API with the zone the
// proposal was made in. Only the zone passed in counts, never the host's.

// Smallest run of consecutive weekdays rendered as a "First–Last" range rather
// than a middot-joined list.
const MIN_RANGE_LENGTH = 3
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
/** Clear of the end of December in every host zone, which is how the year is read. */
const MID_YEAR_MONTH = 6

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

/** Minutes since local midnight from an 'HH:MM' time string. */
export function minutesSinceMidnight(time: string): number {
  const [h, min] = time.split(':').map(Number)
  return h! * MINUTES_PER_HOUR + min!
}

interface DateParts {
  readonly year: number
  /** 0-based, as `Date` counts them. */
  readonly month: number
  readonly day: number
}

function dateParts(date: string): DateParts {
  const [year, month, day] = date.split('-').map(Number)
  return { year: year!, month: month! - 1, day: day! }
}

/** The instant of a 'YYYY-MM-DD' day and an 'HH:MM' time in `timeZone`; '24:00' is the day's end. */
export function proposalInstant(date: string, time: string, timeZone: string): Date {
  const { year, month, day } = dateParts(date)
  const typed = minutesSinceMidnight(time)
  const nextDay = Math.floor(typed / MINUTES_PER_DAY)
  const minutes = typed % MINUTES_PER_DAY
  const hour = Math.floor(minutes / MINUTES_PER_HOUR)
  return wallClockToUtc(
    timeZone,
    year,
    month,
    day + nextDay,
    hour,
    minutes % MINUTES_PER_HOUR,
    0,
    0,
  )
}

/** The slot fields `createSeries` takes, for a first occurrence typed as `date` + `start`. */
export interface SeriesSlotFields {
  readonly startMinutes: number
  readonly durationMin: number
  readonly timeZone: string
  readonly anchorStartAt: string
}

/**
 * A time typed in a spring-forward gap keeps its typed slot and is anchored where
 * generation puts it (#628), as the event dialog does.
 */
export function seriesSlotFields(
  date: string,
  start: string,
  durationMin: number,
  timeZone: string,
): SeriesSlotFields {
  return {
    startMinutes: minutesSinceMidnight(start),
    durationMin,
    timeZone,
    anchorStartAt: proposalInstant(date, start, timeZone).toISOString(),
  }
}

/**
 * When the series ends for a count in the frequency's own unit; null when it has
 * none. The last millisecond before the next day starts, which is the instant
 * `localEndOfDay` gives a browser in `timeZone`.
 */
export function seriesUntil(
  date: string,
  freq: RecurrenceFrequency,
  count: number | undefined,
  timeZone: string,
): Date | null {
  if (count === undefined) return null
  const { year, month, day } = dateParts(computeUntilFromCount(date, freq, count))
  return new Date(wallClockToUtc(timeZone, year, month, day + 1, 0, 0, 0, 0).getTime() - 1)
}

interface SeriesRuleFields {
  readonly weekdays?: readonly number[]
  readonly dayOfMonth?: number
}

/**
 * The rule fields of `recurrence` only: `createSeries` refuses another rule's.
 * They come from the typed date, never from the built instant: a time in a gap
 * that ends the day may build on the next one (#628).
 */
function seriesRuleFields(
  recurrence: RecurrenceFrequency,
  recurrenceDays: readonly DayOfWeek[] | undefined,
  date: string,
): SeriesRuleFields {
  const { year, month, day } = dateParts(date)
  if (recurrence === 'weekly') {
    return recurrenceDays && recurrenceDays.length > 0
      ? { weekdays: recurrenceDays.map((token) => WEEKDAY_ORDER.indexOf(token)) }
      : { weekdays: [localWeekday(year, month, day)] }
  }
  return recurrence === 'monthly' ? { dayOfMonth: day } : {}
}

/**
 * What a proposal built from one of the person's templates adds (cybond-specs#45):
 * the template's blocks under fresh ids and its colour. Validated by the write like
 * any other payload; left out when absent.
 */
interface TemplateFields {
  readonly details?: readonly DetailBlock[]
  readonly color?: string | null
}

function templateFields({ details, color }: EventProposal): TemplateFields {
  return { ...(details !== undefined && { details }), ...(color !== undefined && { color }) }
}

/** A proposed event, in the words of the `proposeEvent` tool. */
export interface EventProposal {
  readonly title: string
  readonly date: string
  readonly start: string
  readonly end: string
  readonly description?: string | undefined
  readonly details?: readonly DetailBlock[] | undefined
  readonly color?: string | null | undefined
}

/** The `createEvent` input a one-off proposal becomes; its id is the caller's to add. */
export interface OneOffEventInput extends TemplateFields {
  readonly title: string
  readonly startAt: string
  readonly endAt: string
  readonly description?: string
}

/** Maps a one-off proposal onto `createEvent`'s input. No `visibility`: the account's default holds. */
export function oneOffEventInput(proposal: EventProposal, timeZone: string): OneOffEventInput {
  const { title, description, date, start, end } = proposal
  return {
    title,
    startAt: proposalInstant(date, start, timeZone).toISOString(),
    endAt: proposalInstant(date, end, timeZone).toISOString(),
    ...(description !== undefined && { description }),
    ...templateFields(proposal),
  }
}

export interface RecurringProposal extends EventProposal {
  readonly recurrence: RecurrenceFrequency
  readonly recurrenceDays?: readonly DayOfWeek[] | undefined
  readonly recurrenceCount?: number | undefined
}

/** The `createSeries` input a recurring proposal becomes; its id is the caller's to add. */
export interface EventSeriesInput extends SeriesRuleFields, SeriesSlotFields, TemplateFields {
  readonly title: string
  readonly description?: string
  readonly freq: RecurrenceFrequency
  readonly until: Date | null
}

/** Maps a recurring proposal onto `createSeries`' input. No `visibility`: the account's default holds. */
export function eventSeriesInput(proposal: RecurringProposal, timeZone: string): EventSeriesInput {
  const { title, description, date, start, end, recurrence } = proposal
  return {
    title,
    ...(description !== undefined && { description }),
    ...templateFields(proposal),
    freq: recurrence,
    ...seriesRuleFields(recurrence, proposal.recurrenceDays, date),
    // The typed wall-clock length: the built instants misread a gap (#628).
    ...seriesSlotFields(
      date,
      start,
      minutesSinceMidnight(end) - minutesSinceMidnight(start),
      timeZone,
    ),
    until: seriesUntil(date, recurrence, proposal.recurrenceCount, timeZone),
  }
}

// The count segment's unit noun per frequency — matches the proposeEvent
// recurrence semantics: weekly's recurrenceCount is a WEEK count (weeks ×
// selected weekdays), while daily/monthly's is a plain occurrence count in that
// frequency's own unit.
const COUNT_UNIT: Record<RecurrenceFrequency, string> = {
  weekly: 'week',
  daily: 'day',
  monthly: 'month',
}

/** The count segment of the summary: `8 weeks` / `4 days` / `6 months` / `1 week`. */
function formatCount(recurrence: RecurrenceFrequency, count: number): string {
  return `${count} ${COUNT_UNIT[recurrence]}${count === 1 ? '' : 's'}`
}

/** `Repeats weekly · Mon–Fri · 8 weeks` — frequency, weekly-only weekday list, optional count. */
export function recurrenceWords(
  recurrence: RecurrenceFrequency,
  recurrenceDays: readonly DayOfWeek[] | undefined,
  recurrenceCount: number | undefined,
): string {
  const segments = [`Repeats ${recurrence}`]
  if (recurrence === 'weekly' && recurrenceDays && recurrenceDays.length > 0) {
    segments.push(formatWeekdays(recurrenceDays))
  }
  if (recurrenceCount !== undefined) {
    segments.push(formatCount(recurrence, recurrenceCount))
  }
  return segments.join(' · ')
}

/** What a proposal is worded by: the moment it is shown, and the person's clock setting. */
export interface ProposalClock {
  readonly now: Date
  readonly use24h: boolean
}

function timeWords(time: string, use24h: boolean): string {
  return use24h ? time : clockTime(minutesSinceMidnight(time) % MINUTES_PER_DAY, false)
}

/** `Mon, Dec 28`, with the year when it is not the one `timeZone` is in. */
export function proposalDayLabel(date: string, timeZone: string, { now }: ProposalClock): string {
  return friendlyDay(date, new Date(zonedWallClock(timeZone, now).year, MID_YEAR_MONTH))
}

/** `Mon, Dec 28 · 6:00 PM – 6:30 PM`, as the website's card words it. */
export function proposalTimeLabel(
  date: string,
  start: string,
  end: string,
  timeZone: string,
  clock: ProposalClock,
): string {
  const times = `${timeWords(start, clock.use24h)} – ${timeWords(end, clock.use24h)}`
  return `${proposalDayLabel(date, timeZone, clock)} · ${times}`
}
