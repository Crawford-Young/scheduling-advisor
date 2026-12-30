// A series' repeat pattern in words (cybond-specs#46): "Every weekday",
// "Weekends", "Mon, Wed, Fri", "Monthly on the 3rd". Pure and client-safe: the
// calendar page builds the popover's map with it on the server, and the Events
// list calls it in the browser. Rule only, no time or length: those sit on the
// event itself. A series with several times a day (cybond-specs#58) is the
// exception: its words name each time, or count them for a reader that shows
// them itself. Titles are typed text and never go in the words. `formatSeriesLabel` (`pattern-label.ts`) is the compact label
// with the time, which Cy's context still reads.
import type { SeriesFreq } from '@/lib/schemas/series'
import {
  formatSeriesTiming,
  formatTimeOfDay,
  seriesEndsPiece,
  seriesTimePieces,
  slotDaysSuffix,
} from '@/lib/pattern-label'
import { BASE_SLOT, type DayVariant, type SeriesSlot } from '@/lib/schemas/series-variants'
import { DEFAULT_TIME_ZONE } from '@/lib/series-generation'
import { ruleWeekdays, slotRunsOn, variantAt } from '@/lib/series-slots'
import type { SharedParts } from '@/lib/sharing-strictness'

/** Sunday-first, as `event_series.weekdays` stores them (0-6). */
const DAY_SHORT_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const

const SUNDAY = 0
const SATURDAY = 6
const DAYS_PER_WEEK = 7
/** Monday to Friday, Sunday-first. */
const WEEKDAYS: readonly number[] = [1, 2, 3, 4, 5]
/** Every day of the week, Sunday-first: a daily series' days. */
export const EVERY_DAY: readonly number[] = [SUNDAY, ...WEEKDAYS, SATURDAY]
const WEEKEND: readonly number[] = [SUNDAY, SATURDAY]
const DAY_LIST_SEPARATOR = ', '

/** The schema's nth-weekday marker for "the last one of the month". */
const LAST_NTH_ORDINAL = -1
/** A missing day of the month or month reads as the first (the schema's defaults). */
const FIRST = 1
/** `month` is 1-based; the names list is 0-based. */
const MONTH_OFFSET = 1

const ORDINAL_RULES = new Intl.PluralRules('en-US', { type: 'ordinal' })
const ORDINAL_SUFFIXES: Readonly<Record<Intl.LDMLPluralRule, string>> = {
  zero: 'th',
  one: 'st',
  two: 'nd',
  few: 'rd',
  many: 'th',
  other: 'th',
}

/**
 * The rule fields the words read. Structural, so a stored row, the Events
 * list's row and a test fixture all fit. `dayVariants` is optional: only its
 * length is read, and the column arrives in a later change. `timeZone` is the
 * zone the series is kept in (UTC when it has none), for the link only.
 */
export interface SeriesPatternInput {
  readonly freq: SeriesFreq
  readonly weekdays: readonly number[] | null
  readonly dayOfMonth: number | null
  readonly nthOrdinal: number | null
  readonly nthWeekday: number | null
  readonly month: number | null
  readonly dayVariants?: readonly unknown[]
  readonly timeZone?: string | null
  /** The series' own time and its other times of the day, for the words of a series with several. */
  readonly startMinutes?: number
  readonly slots?: readonly PatternSlot[]
}

interface PatternSlot {
  readonly startMinutes: number
  readonly weekdays?: readonly number[]
}

/** The clock to name a series' times in; without it they are only counted. */
export interface PatternClock {
  readonly use24h: boolean
}

/** When one of a series' times runs on one weekday (cybond-specs#58). */
export interface SeriesDayTime {
  /** Sunday-first (0-6). */
  readonly weekday: number
  /** The number its occurrences carry (`events.series_slot`); 0 is the series' own time. */
  readonly slot: number
  readonly startMinutes: number
}

/** A series as `buildSeriesLinks` reads it: the words' fields and its times of each day. */
export interface SeriesLinkInput extends SeriesPatternInput {
  readonly id: string
  readonly startMinutes: number
  readonly slots?: readonly SeriesSlot[]
  readonly dayVariants?: readonly DayVariant[]
}

/** A series' words, the link that opens it, and what an edit asks about it. */
export interface SeriesPatternLink {
  readonly pattern: string
  readonly href: string
  /** Some weekday has its own title or time, so "Every <Weekday>" is offered. */
  readonly hasVariants: boolean
  /** The zone core reads an occurrence's weekday and date in (UTC when none is stored). */
  readonly timeZone: string
  /**
   * The times "Every <Weekday>, <time>" can stand for, on the series' own
   * clock: each time of each weekday a weekly or daily series runs on, none
   * otherwise, as core refuses the rest (`NOT_ON_SERIES_DAY`,
   * `SERIES_DAY_FREQ_ERROR`).
   */
  readonly times: readonly SeriesDayTime[]
  /**
   * What the series shares, its blocks by id with no content. They are the
   * series' own, not a weekday's, as core measures an "All in series" edit
   * against; a rule change is measured against each weekday's.
   */
  readonly sharing: SharedParts
}

/** A Sunday-first weekday (0-6, as `Date#getDay()` gives it) in full: "Monday". */
export function weekdayName(day: number): string {
  return DAY_NAMES[day]!
}

/** One time of one weekday, as the merge preview and an open series list it. */
export interface SeriesDayLine {
  readonly weekday: number
  readonly title: string
  readonly startMinutes: number
  readonly durationMin: number
}

/** "Tuesday: Drills, 7:30 AM · 45m", its time on the series' own clock. */
export function formatSeriesDayLine(
  { weekday, title, startMinutes, durationMin }: SeriesDayLine,
  use24h: boolean,
): string {
  const timing = formatSeriesTiming({ startMinutes, durationMin, until: null }, use24h)
  return `${weekdayName(weekday)}: ${title}, ${timing}`
}

/** "1st", "2nd", "3rd", "11th", "22nd". */
function ordinal(n: number): string {
  return `${n}${ORDINAL_SUFFIXES[ORDINAL_RULES.select(n)]}`
}

/** `days` (unique, Sunday-first) equals `set`. */
function isExactly(days: readonly number[], set: readonly number[]): boolean {
  return days.length === set.length && set.every((day) => days.includes(day))
}

/** Monday-first position of a Sunday-first weekday: Sunday sorts last. */
function mondayFirst(day: number): number {
  return (day + DAYS_PER_WEEK - 1) % DAYS_PER_WEEK
}

function weeklyWords(weekdays: readonly number[] | null): string {
  const days = [...new Set(weekdays ?? [])].sort((a, b) => mondayFirst(a) - mondayFirst(b))
  if (days.length === 0) return 'Every week'
  if (days.length === DAYS_PER_WEEK) return 'Every day'
  if (isExactly(days, WEEKDAYS)) return 'Every weekday'
  if (isExactly(days, WEEKEND)) return 'Weekends'
  if (days.length === 1) return `Every ${DAY_NAMES[days[0]!]}`
  return days.map((day) => DAY_SHORT_NAMES[day]).join(DAY_LIST_SEPARATOR)
}

function monthlyWords(series: SeriesPatternInput): string {
  const { nthOrdinal, nthWeekday } = series
  if (nthOrdinal !== null && nthWeekday !== null) {
    const nth = nthOrdinal === LAST_NTH_ORDINAL ? 'last' : ordinal(nthOrdinal)
    return `Monthly on the ${nth} ${DAY_NAMES[nthWeekday]}`
  }
  return `Monthly on the ${ordinal(series.dayOfMonth ?? FIRST)}`
}

function ruleWords(series: SeriesPatternInput): string {
  switch (series.freq) {
    case 'daily':
      return 'Every day'
    case 'weekly':
      return weeklyWords(series.weekdays)
    case 'monthly':
      return monthlyWords(series)
    case 'yearly':
      return `Yearly on ${MONTH_NAMES[(series.month ?? FIRST) - MONTH_OFFSET]} ${series.dayOfMonth ?? FIRST}`
  }
}

/** " at 9:00, 18:00 (Mon)": every time of the day, in time order. */
function timesWords(startMinutes: number, slots: readonly PatternSlot[], use24h: boolean): string {
  const times: readonly PatternSlot[] = [{ startMinutes }, ...slots]
  return ` at ${[...times]
    .sort((a, b) => a.startMinutes - b.startMinutes)
    .map((t) => `${formatTimeOfDay(t.startMinutes, use24h)}${slotDaysSuffix(t.weekdays)}`)
    .join(DAY_LIST_SEPARATOR)}`
}

/**
 * How many times each day of the rule has, when they all have the same number;
 * nothing to say when they differ, or when no day has more than one.
 */
function sharedTimeCount(
  series: SeriesPatternInput,
  slots: readonly PatternSlot[],
): number | undefined {
  const counts = new Set(
    ruleWeekdays(series).map(
      (weekday) => 1 + slots.filter((slot) => slotRunsOn(slot, weekday)).length,
    ),
  )
  const [count = 1] = counts
  return counts.size === 1 && count > 1 ? count : undefined
}

function variantsNote(count: number): string {
  return `${count} ${count === 1 ? 'variant' : 'variants'}`
}

/** A series' days, then what else its row says, each as a short piece of its own. */
export interface SeriesRowWords {
  readonly days: string
  readonly pieces: readonly string[]
}

export interface SeriesRowInput extends SeriesPatternInput {
  readonly startMinutes: number
  readonly durationMin: number
  readonly until: Date | null
  readonly slots: readonly SeriesSlot[]
  readonly dayVariants: readonly unknown[]
}

/**
 * A row of a series with several times a day or per-day variants, as separate
 * pieces: each time, the variant count, the end date. Null for any other
 * series, whose row is one line. The times are listed, so they are not counted.
 */
export function seriesRowWords(series: SeriesRowInput, use24h: boolean): SeriesRowWords | null {
  const variants = series.dayVariants.length
  if (variants === 0 && series.slots.length === 0) return null
  const pieces = seriesTimePieces(series, use24h)
  if (variants > 0) pieces.push(variantsNote(variants))
  if (series.until !== null) pieces.push(seriesEndsPiece(series.until))
  return { days: ruleWords(series), pieces }
}

/**
 * The series' pattern in words: "Every day", "Every weekday", "Weekends",
 * "Every Tuesday", "Mon, Wed, Fri", "Monthly on the 3rd", "Monthly on the last
 * Sunday", "Yearly on March 5"; with several times a day, " at 9:00, 18:00"
 * (": 2 times" with no `clock`, where every day has that many); with per-day variants, ": N variants" last.
 */
export function describeSeriesPattern(series: SeriesPatternInput, clock?: PatternClock): string {
  const { slots = [], startMinutes } = series
  const several = slots.length > 0
  const named = several && clock !== undefined && startMinutes !== undefined
  const times = named ? timesWords(startMinutes, slots, clock.use24h) : ''
  const words = `${ruleWords(series)}${times}`
  const count = named ? undefined : sharedTimeCount(series, slots)
  const notes = count === undefined ? [] : [`${count} times`]
  const variants = series.dayVariants?.length ?? 0
  if (variants > 0) notes.push(variantsNote(variants))
  return notes.length === 0 ? words : `${words}: ${notes.join(DAY_LIST_SEPARATOR)}`
}

/** Where "View series" goes: the series' editor on the Events page (`?edit=`). */
export function seriesHref(seriesId: string): string {
  return `/events?edit=${encodeURIComponent(seriesId)}`
}

/** The weekdays a rule runs on: every one when daily, its own when weekly, else none. */
export function ruleDaysOf(
  freq: SeriesFreq | 'none',
  weekdays: readonly number[],
): readonly number[] {
  if (freq === 'daily') return EVERY_DAY
  return freq === 'weekly' ? weekdays : []
}

/** The variants a series with this rule keeps: those on a weekday it runs on, each of its times. */
export function variantsOnRuleDays(
  variants: readonly DayVariant[],
  freq: SeriesFreq | 'none',
  weekdays: readonly number[],
): readonly DayVariant[] {
  const days = ruleDaysOf(freq, weekdays)
  return variants.filter((variant) => days.includes(variant.weekday))
}

/** Each time of each weekday the rule runs on, with a weekday's own start read. */
function dayTimes(series: SeriesLinkInput): readonly SeriesDayTime[] {
  const { startMinutes, slots = [], dayVariants = [] } = series
  return ruleWeekdays(series).flatMap((weekday) =>
    [{ slot: BASE_SLOT, startMinutes }, ...slots.filter((slot) => slotRunsOn(slot, weekday))].map(
      (time) => ({
        weekday,
        slot: time.slot,
        startMinutes: variantAt(dayVariants, weekday, time.slot)?.startMinutes ?? time.startMinutes,
      }),
    ),
  )
}

/**
 * Series id → its words, link and sharing, for the calendar's popover and edit
 * dialog. Only for the owner's own calendar: it says what the series shares.
 */
export function buildSeriesLinks(
  series: readonly (SeriesLinkInput & SharedParts)[],
  clock?: PatternClock,
): Readonly<Record<string, SeriesPatternLink>> {
  return Object.fromEntries(
    series.map((s) => [
      s.id,
      {
        pattern: describeSeriesPattern(s, clock),
        href: seriesHref(s.id),
        hasVariants: (s.dayVariants?.length ?? 0) > 0,
        timeZone: s.timeZone ?? DEFAULT_TIME_ZONE,
        times: dayTimes(s),
        sharing: {
          visibility: s.visibility,
          locationVisible: s.locationVisible,
          descriptionVisible: s.descriptionVisible,
          details: s.details.map(({ id, shared }) => ({ id, shared })),
        },
      },
    ]),
  )
}
