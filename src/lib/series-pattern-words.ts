// A series' repeat pattern in words (cybond-specs#46): "Every weekday",
// "Weekends", "Mon, Wed, Fri", "Monthly on the 3rd". Pure and client-safe: the
// calendar page builds the popover's map with it on the server, and the Events
// list calls it in the browser. Rule only, no time or length: those sit on the
// event itself. `formatSeriesLabel` (`pattern-label.ts`) is the compact label
// with the time, which Cy's context still reads.
import type { SeriesFreq } from '@/lib/schemas/series'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { DEFAULT_TIME_ZONE } from '@/lib/series-generation'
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
   * The weekdays (Sunday-first) "Every <Weekday>" can stand on: a weekly
   * series' own, all seven for a daily one, none otherwise, as core refuses
   * the rest (`NOT_ON_SERIES_DAY`, `SERIES_DAY_FREQ_ERROR`).
   */
  readonly ruleDays: readonly number[]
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

/**
 * The series' pattern in words: "Every day", "Every weekday", "Weekends",
 * "Every Tuesday", "Mon, Wed, Fri", "Monthly on the 3rd", "Monthly on the last
 * Sunday", "Yearly on March 5"; with per-day variants, ": N variants" after it.
 */
export function describeSeriesPattern(series: SeriesPatternInput): string {
  const words = ruleWords(series)
  const variants = series.dayVariants?.length ?? 0
  if (variants === 0) return words
  return `${words}: ${variants} ${variants === 1 ? 'variant' : 'variants'}`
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

/** The variants a series with this rule keeps: those on a weekday it runs on. */
export function variantsOnRuleDays(
  variants: readonly DayVariant[],
  freq: SeriesFreq | 'none',
  weekdays: readonly number[],
): readonly DayVariant[] {
  const days = ruleDaysOf(freq, weekdays)
  return variants.filter((variant) => days.includes(variant.weekday))
}

/**
 * Series id → its words, link and sharing, for the calendar's popover and edit
 * dialog. Only for the owner's own calendar: it says what the series shares.
 */
export function buildSeriesLinks(
  series: readonly (SeriesPatternInput & SharedParts & { readonly id: string })[],
): Readonly<Record<string, SeriesPatternLink>> {
  return Object.fromEntries(
    series.map((s) => [
      s.id,
      {
        pattern: describeSeriesPattern(s),
        href: seriesHref(s.id),
        hasVariants: (s.dayVariants?.length ?? 0) > 0,
        timeZone: s.timeZone ?? DEFAULT_TIME_ZONE,
        ruleDays: ruleDaysOf(s.freq, s.weekdays ?? []),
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
