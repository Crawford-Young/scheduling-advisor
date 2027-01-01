// Google Calendar import (cybond-specs#44): maps a recurring Google master onto
// a Cybond series rule. Pure: no auth, no db, no network. A master whose rule
// Cybond cannot repeat exactly returns a typed `unsupported` reason, and the
// caller imports its expanded instances instead (a `fallback` link,
// docs/agents/google-import.md). Never approximate: a wrong series creates
// events on days Google has none, so anything doubtful falls back.
import { canonicalSeriesTimeZone } from '@/lib/schemas/series'
import {
  addCalendarDays,
  localWeekday,
  nthWeekdayDate,
  wallClockToUtc,
  zonedWallClock,
} from '@/lib/series-generation'

/** The slice of a Google event the mapper reads (fits `calendar_v3.Schema$EventDateTime`). */
export interface GoogleEventDateTime {
  readonly date?: string | null
  readonly dateTime?: string | null
  readonly timeZone?: string | null
}

/** The slice of a recurring Google master the mapper reads (fits `calendar_v3.Schema$Event`). */
export interface GoogleRecurringMaster {
  readonly start?: GoogleEventDateTime | null
  readonly end?: GoogleEventDateTime | null
  readonly recurrence?: readonly string[] | null
}

export interface DailyRule {
  readonly freq: 'daily'
}
export interface WeeklyRule {
  readonly freq: 'weekly'
  /** Sunday-first 0–6, sorted, as `event_series.weekdays`. */
  readonly weekdays: readonly number[]
}
export interface MonthlyDayRule {
  readonly freq: 'monthly'
  readonly dayOfMonth: number
}
export interface MonthlyNthRule {
  readonly freq: 'monthly'
  /** 1–4, or -1 for the last. */
  readonly nthOrdinal: number
  readonly nthWeekday: number
}
export interface YearlyRule {
  readonly freq: 'yearly'
  /** 1–12. */
  readonly month: number
  readonly dayOfMonth: number
}
/** The `event_series` rule fields, one shape per frequency. */
export type GoogleSeriesRule = DailyRule | WeeklyRule | MonthlyDayRule | MonthlyNthRule | YearlyRule

/** A master Cybond can repeat, in `event_series` terms. */
export interface MappedGoogleSeries {
  readonly rule: GoogleSeriesRule
  /** The master's first start: the series' `starts_at` anchor. */
  readonly startsAt: Date
  /** Local wall-clock minutes since midnight in `timeZone`. */
  readonly startMinutes: number
  /** Wall-clock length in minutes (#294), not the real minutes between the instants. */
  readonly durationMin: number
  readonly timeZone: string
  /** Inclusive: the last slot starts at or before it. COUNT becomes its last day's end. */
  readonly until: Date | null
  /** The master's EXDATE starts, in order: the caller skips those occurrences. */
  readonly exdates: readonly Date[]
  /**
   * The master's RDATE starts, in order and deduplicated: extra occurrences
   * beside the rule's, each `durationMin` long. An EXDATE removes one, and one
   * on a rule occurrence's own instant is that occurrence (RFC 5545 collapses them).
   */
  readonly rdates: readonly Date[]
}

/**
 * Why a master falls back to expanded instances.
 * - `interval`: INTERVAL > 1. `sub-daily`: HOURLY, MINUTELY or SECONDLY.
 * - `several-month-days`, `several-months`, `several-weekdays`: a list where
 *   Cybond holds one value. `mixed-ordinals`: BYDAY with different ordinals.
 * - `ordinal`: a monthly BYDAY with no ordinal, or one outside 1–4 and -1.
 * - `month-day`: a day not in every month (29–31, counted from the end, or
 *   29 February): Google skips the short month, Cybond would clamp into it.
 * - `bysetpos`, `exrule`, `rule-part` (any other BY part, or one the
 *   frequency cannot take): rule features Cybond has no field for.
 *   `rdate-period`: an RDATE `VALUE=PERIOD` (a start with its own length).
 * - `all-day`: a series has no all-day form.
 * - `start-off-rule`: the master starts on a day its rule does not produce
 *   (Google keeps that first slot; a Cybond series would drop it).
 * - `until-before-start`: UNTIL is before the master's start. RFC 5545 still
 *   counts the start as an instance; a Cybond series would generate nothing.
 * - `no-rrule`, `several-rrules`, `time-zone`, `duration`, `malformed`: no
 *   single readable rule, zone or length.
 */
export type RruleUnsupportedReason =
  | 'interval'
  | 'sub-daily'
  | 'several-month-days'
  | 'several-months'
  | 'several-weekdays'
  | 'mixed-ordinals'
  | 'ordinal'
  | 'month-day'
  | 'bysetpos'
  | 'rdate-period'
  | 'exrule'
  | 'rule-part'
  | 'all-day'
  | 'start-off-rule'
  | 'until-before-start'
  | 'no-rrule'
  | 'several-rrules'
  | 'time-zone'
  | 'duration'
  | 'malformed'

export interface MappedSeriesResult {
  readonly kind: 'series'
  readonly series: MappedGoogleSeries
}
export interface UnsupportedResult {
  readonly kind: 'unsupported'
  readonly reason: RruleUnsupportedReason
}
export type GoogleRruleMapping = MappedSeriesResult | UnsupportedResult

// A step either yields its value or the reason to fall back. No value type
// below is a string, so `typeof x === 'string'` tells them apart.
type Outcome<T> = T | RruleUnsupportedReason

function failed<T>(outcome: Outcome<T>): outcome is RruleUnsupportedReason {
  return typeof outcome === 'string'
}

/**
 * The mapper's version, stored in a calendar's `last_summary` after each run
 * (#756). Raise it whenever the mapper repeats something it fell back on before:
 * a calendar with a live fallback master whose stored version is older lists in
 * full once, so that master is remapped and its rows adopted. 2: RDATE (#756).
 */
export const MAPPER_VERSION = 2

const MS_PER_MINUTE = 60_000
const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
const DAYS_PER_WEEK = 7
const MONTHS_PER_YEAR = 12
const LAST_ORDINAL = -1
const MAX_ORDINAL = 4
/** Every month has a 28th; a later day is skipped in short months by Google. */
const MAX_MONTHLY_DAY = 28
const MAX_DAY = 31
const FEBRUARY = 2
const LEAP_DAY = 29
/** Far beyond any real rule; keeps the computed last date a valid Date. */
const MAX_RRULE_COUNT = 100_000
const LAST_HOUR = 23
const LAST_MINUTE = 59
const LAST_SECOND = 59
const LAST_MS = 999

const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const
const FREQS: Readonly<Record<string, GoogleSeriesRule['freq']>> = {
  DAILY: 'daily',
  WEEKLY: 'weekly',
  MONTHLY: 'monthly',
  YEARLY: 'yearly',
}
const SUB_DAILY_FREQS: ReadonlySet<string> = new Set(['HOURLY', 'MINUTELY', 'SECONDLY'])
// WKST only matters at INTERVAL > 1, which falls back anyway.
const READ_PARTS: ReadonlySet<string> = new Set([
  'FREQ',
  'INTERVAL',
  'COUNT',
  'UNTIL',
  'BYDAY',
  'BYMONTHDAY',
  'BYMONTH',
  'BYSETPOS',
  'WKST',
])

const POSITIVE_INT = /^\d+$/
const SIGNED_INT = /^[+-]?\d+$/
const BYDAY_TOKEN = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/
const ICAL_TIME = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/

interface CalendarDay {
  readonly year: number
  /** 0-based, as Date.UTC. */
  readonly month: number
  readonly day: number
}

/** One EXDATE or RDATE line: its parameters and its comma-separated values. */
interface DateLine {
  readonly params: ReadonlyMap<string, string>
  readonly values: readonly string[]
}

interface RecurrenceLines {
  readonly rrules: readonly string[]
  readonly exdates: readonly DateLine[]
  readonly rdates: readonly DateLine[]
}

function parseParams(params: readonly string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const param of params) {
    const eq = param.indexOf('=')
    if (eq > 0) map.set(param.slice(0, eq).toUpperCase(), param.slice(eq + 1))
  }
  return map
}

function readLines(recurrence: readonly string[]): Outcome<RecurrenceLines> {
  const rrules: string[] = []
  const exdates: DateLine[] = []
  const rdates: DateLine[] = []
  for (const line of recurrence) {
    const colon = line.indexOf(':')
    if (colon < 0) return 'malformed'
    const [name = '', ...params] = line.slice(0, colon).split(';')
    const value = line.slice(colon + 1)
    switch (name.toUpperCase()) {
      case 'RRULE':
        rrules.push(value)
        break
      case 'EXDATE':
        exdates.push({ params: parseParams(params), values: value.split(',') })
        break
      case 'RDATE':
        rdates.push({ params: parseParams(params), values: value.split(',') })
        break
      case 'EXRULE':
        return 'exrule'
      default:
        return 'malformed'
    }
  }
  return { rrules, exdates, rdates }
}

function readRuleParts(rrule: string): Outcome<Map<string, string>> {
  const parts = new Map<string, string>()
  for (const part of rrule.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0 || eq === part.length - 1) return 'malformed'
    parts.set(part.slice(0, eq).toUpperCase(), part.slice(eq + 1).toUpperCase())
  }
  return parts
}

interface IcalTime {
  readonly day: CalendarDay
  readonly time: readonly number[] | null
  readonly utc: boolean
}

function parseIcalTime(value: string): IcalTime | null {
  const m = ICAL_TIME.exec(value)
  if (!m) return null
  const [year, month, day] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])]
  const check = new Date(Date.UTC(year, month, day))
  if (check.getUTCMonth() !== month || check.getUTCDate() !== day) return null
  const time = m[4] === undefined ? null : [Number(m[4]), Number(m[5]), Number(m[6])]
  return { day: { year, month, day }, time, utc: m[7] === 'Z' }
}

function endOfDay(zone: string, day: CalendarDay): Date {
  return wallClockToUtc(
    zone,
    day.year,
    day.month,
    day.day,
    LAST_HOUR,
    LAST_MINUTE,
    LAST_SECOND,
    LAST_MS,
  )
}

/** An UNTIL or EXDATE value as an instant; a bare date reads as `dateOnly` on that day. */
function icalInstant(
  value: string,
  zone: string,
  dateOnly: (day: CalendarDay) => Date,
): Date | null {
  const parsed = parseIcalTime(value)
  if (!parsed) return null
  return parsed.time ? timedInstant(parsed, parsed.time, zone) : dateOnly(parsed.day)
}

/** A value with a time: UTC with a trailing `Z`, else wall-clock time in `zone`. */
function timedInstant({ day, utc }: IcalTime, time: readonly number[], zone: string): Date {
  const [hour = 0, minute = 0, second = 0] = time
  if (utc) return new Date(Date.UTC(day.year, day.month, day.day, hour, minute, second))
  return wallClockToUtc(zone, day.year, day.month, day.day, hour, minute, second, 0)
}

function positiveInt(value: string): number | null {
  if (!POSITIVE_INT.test(value)) return null
  const n = Number(value)
  return n > 0 ? n : null
}

/** One BYMONTHDAY value, 1..max; a list or a day counted from the end falls back. */
function monthDay(value: string, max: number): Outcome<number> {
  const values = value.split(',')
  if (values.length > 1) return 'several-month-days'
  if (!SIGNED_INT.test(value)) return 'malformed'
  const day = Number(value)
  return day >= 1 && day <= max ? day : 'month-day'
}

interface ByDay {
  readonly ordinal: number | null
  readonly weekday: number
}

function readByDay(value: string): Outcome<ByDay[]> {
  const days: ByDay[] = []
  for (const token of value.split(',')) {
    const m = BYDAY_TOKEN.exec(token)
    if (!m) return 'malformed'
    const ordinal = m[1] === undefined ? null : Number(m[1])
    if (ordinal === 0) return 'malformed'
    days.push({ ordinal, weekday: WEEKDAY_CODES.indexOf(m[2] as (typeof WEEKDAY_CODES)[number]) })
  }
  return days
}

function weeklyRule(parts: ReadonlyMap<string, string>, start: CalendarDay): Outcome<WeeklyRule> {
  if (parts.has('BYMONTHDAY') || parts.has('BYMONTH')) return 'rule-part'
  const byDay = parts.get('BYDAY')
  // RFC 5545: a weekly rule with no BYDAY repeats on the start's weekday.
  if (byDay === undefined) {
    return { freq: 'weekly', weekdays: [localWeekday(start.year, start.month, start.day)] }
  }
  const days = readByDay(byDay)
  if (failed(days)) return days
  if (days.some((d) => d.ordinal !== null)) return 'malformed'
  const weekdays = [...new Set(days.map((d) => d.weekday))].sort((a, b) => a - b)
  return { freq: 'weekly', weekdays }
}

function monthlyNthRule(byDay: string): Outcome<MonthlyNthRule> {
  const days = readByDay(byDay)
  if (failed(days)) return days
  if (new Set(days.map((d) => d.ordinal)).size > 1) return 'mixed-ordinals'
  const [{ ordinal, weekday }] = days as [ByDay]
  if (ordinal === null || (ordinal !== LAST_ORDINAL && (ordinal < 1 || ordinal > MAX_ORDINAL))) {
    return 'ordinal'
  }
  if (days.length > 1) return 'several-weekdays'
  return { freq: 'monthly', nthOrdinal: ordinal, nthWeekday: weekday }
}

function monthlyRule(
  parts: ReadonlyMap<string, string>,
  start: CalendarDay,
): Outcome<MonthlyDayRule | MonthlyNthRule> {
  const byMonthDay = parts.get('BYMONTHDAY')
  const byDay = parts.get('BYDAY')
  if (parts.has('BYMONTH') || (byMonthDay !== undefined && byDay !== undefined)) return 'rule-part'
  if (byDay !== undefined) return monthlyNthRule(byDay)
  // RFC 5545: no BYMONTHDAY or BYDAY repeats on the start's day of month.
  const day = monthDay(byMonthDay ?? String(start.day), MAX_MONTHLY_DAY)
  if (failed(day)) return day
  return { freq: 'monthly', dayOfMonth: day }
}

function yearlyRule(parts: ReadonlyMap<string, string>, start: CalendarDay): Outcome<YearlyRule> {
  if (parts.has('BYDAY')) return 'rule-part'
  const byMonth = parts.get('BYMONTH')
  if (byMonth?.includes(',')) return 'several-months'
  // RFC 5545 expands a yearly BYMONTHDAY across every month when BYMONTH is absent
  // (12 occurrences a year, COUNT in months); Cybond holds one month, so never approximate.
  if (byMonth === undefined && parts.has('BYMONTHDAY')) return 'rule-part'
  // A missing BYMONTH (with no BYMONTHDAY) or BYMONTHDAY comes from the start date.
  const month = byMonth === undefined ? start.month + 1 : positiveInt(byMonth)
  if (month === null || month > MONTHS_PER_YEAR) return 'malformed'
  const day = monthDay(parts.get('BYMONTHDAY') ?? String(start.day), MAX_DAY)
  if (failed(day)) return day
  if (month === FEBRUARY && day === LEAP_DAY) return 'month-day'
  return { freq: 'yearly', month, dayOfMonth: day }
}

function ruleFor(
  freq: GoogleSeriesRule['freq'],
  parts: ReadonlyMap<string, string>,
  start: CalendarDay,
): Outcome<GoogleSeriesRule> {
  switch (freq) {
    case 'daily':
      return ['BYDAY', 'BYMONTHDAY', 'BYMONTH'].some((p) => parts.has(p))
        ? 'rule-part'
        : { freq: 'daily' }
    case 'weekly':
      return weeklyRule(parts, start)
    case 'monthly':
      return monthlyRule(parts, start)
    case 'yearly':
      return yearlyRule(parts, start)
  }
}

function startsOnRule(rule: GoogleSeriesRule, start: CalendarDay): boolean {
  switch (rule.freq) {
    case 'daily':
      return true
    case 'weekly':
      return rule.weekdays.includes(localWeekday(start.year, start.month, start.day))
    case 'monthly':
      return 'dayOfMonth' in rule
        ? start.day === rule.dayOfMonth
        : start.day === nthWeekdayDate(start.year, start.month, rule.nthOrdinal, rule.nthWeekday)
    case 'yearly':
      return start.month === rule.month - 1 && start.day === rule.dayOfMonth
  }
}

interface YearMonth {
  readonly year: number
  readonly month: number
}

function addMonths(day: CalendarDay, n: number): YearMonth {
  const total = day.month + n
  return {
    year: day.year + Math.floor(total / MONTHS_PER_YEAR),
    month: total % MONTHS_PER_YEAR,
  }
}

/** The day of the rule's `count`-th occurrence, counting the (on-rule) start as the first. */
function lastOccurrenceDay(rule: GoogleSeriesRule, start: CalendarDay, count: number): CalendarDay {
  const n = count - 1
  switch (rule.freq) {
    case 'daily':
      return addCalendarDays(start.year, start.month, start.day, n)
    case 'weekly': {
      const first = localWeekday(start.year, start.month, start.day)
      const offsets = [...Array(DAYS_PER_WEEK).keys()].filter((d) =>
        rule.weekdays.includes((first + d) % DAYS_PER_WEEK),
      )
      const shift = DAYS_PER_WEEK * Math.floor(n / offsets.length) + offsets[n % offsets.length]!
      return addCalendarDays(start.year, start.month, start.day, shift)
    }
    case 'monthly': {
      const { year, month } = addMonths(start, n)
      const day =
        'dayOfMonth' in rule
          ? rule.dayOfMonth
          : nthWeekdayDate(year, month, rule.nthOrdinal, rule.nthWeekday)
      return { year, month, day }
    }
    case 'yearly':
      return { year: start.year + n, month: rule.month - 1, day: rule.dayOfMonth }
  }
}

function untilFor(
  parts: ReadonlyMap<string, string>,
  rule: GoogleSeriesRule,
  start: CalendarDay,
  zone: string,
): Outcome<Date | null> {
  const count = parts.get('COUNT')
  const until = parts.get('UNTIL')
  if (count !== undefined && until !== undefined) return 'malformed'
  if (until !== undefined) {
    return icalInstant(until, zone, (day) => endOfDay(zone, day)) ?? 'malformed'
  }
  if (count === undefined) return null
  const n = positiveInt(count)
  if (n === null || n > MAX_RRULE_COUNT) return 'malformed'
  return endOfDay(zone, lastOccurrenceDay(rule, start, n))
}

/** A bare date's instant in an EXDATE or an RDATE: that day at the series' start time in `zone`. */
function atStartTime(zone: string, startMinutes: number): (day: CalendarDay) => Date {
  const hour = Math.floor(startMinutes / MINUTES_PER_HOUR)
  const minute = startMinutes % MINUTES_PER_HOUR
  return (day) => wallClockToUtc(zone, day.year, day.month, day.day, hour, minute, 0, 0)
}

function exdatesFor(
  lines: readonly DateLine[],
  zone: string,
  startMinutes: number,
): Outcome<Date[]> {
  const exdates: Date[] = []
  for (const line of lines) {
    const tzid = line.params.get('TZID')
    const lineZone = tzid === undefined ? zone : canonicalSeriesTimeZone(tzid)
    if (lineZone === null) return 'malformed'
    for (const value of line.values) {
      // A bare date names that day's occurrence, at the series' start time.
      const instant = icalInstant(value, lineZone, atStartTime(zone, startMinutes))
      if (!instant) return 'malformed'
      exdates.push(instant)
    }
  }
  return exdates.sort((a, b) => a.getTime() - b.getTime())
}

/**
 * Whether `instant` stands at a rule's time of day, `startMinutes` in
 * `timeZone`, where generation resolves that day's slot (`wallClockToUtc`, a
 * spring-forward gap included): the time half of a rule slot. The sweep's
 * skipped slots read it too (src/server/google-import/skip-slots.ts, #756).
 */
export function atRuleTime(instant: Date, timeZone: string, startMinutes: number): boolean {
  const day = zonedWallClock(timeZone, instant)
  const hour = Math.floor(startMinutes / MINUTES_PER_HOUR)
  const minute = startMinutes % MINUTES_PER_HOUR
  const slot = wallClockToUtc(timeZone, day.year, day.month, day.day, hour, minute, 0, 0)
  return slot.getTime() === instant.getTime()
}

/** What `onGoogleRuleTime` reads of a series: its rule's time and Cybond's move of it. */
export interface RuleTimeSeries {
  readonly timeZone: string | null
  readonly startMinutes: number
  /** Minutes "All in series" moved the series since Google last wrote it (#474). */
  readonly importOffsetMin: number
  /** The series' first start: Google's DTSTART, moved by any "All in series" move. */
  readonly startsAt: Date | null
}

/**
 * Whether a skipped slot (an EXDATE or a child's original start) is a slot of
 * Google's own rule (#756): at the rule's time of day in Google's frame. That
 * time is the series' rule time less its offset when the rule resolves to the
 * series' first start on its day (the import writes it so, and an "All in
 * series" move shifts both, so a first start the move put at a spring-forward
 * gap's end still reads as the moved rule time, #616), else the first start's
 * own wall clock less the offset (a rule edit in Cybond moves the rule's time
 * but never that start, #518). Google lists its exceptions on those slots only;
 * an RDATE is never on one (the mapper drops it there as the rule's own
 * occurrence), so an RDATE occurrence's link, whatever its state or etag (a
 * calendar deselected with its rows kept included), or an EXDATE cancelling an
 * RDATE, never empties a rule day. Only the time is read: a day the rule as it
 * stands does not generate on is skipped or not to the same effect. A series
 * with no first start keeps every slot, as before. A first start Google gave
 * inside a gap is the instant Google returns, past the gap; the mapper reads
 * the rule's time from that same instant, so the two agree.
 */
export function onGoogleRuleTime(row: RuleTimeSeries, slot: Date): boolean {
  if (row.startsAt === null) return true
  const timeZone = row.timeZone ?? 'UTC'
  const start = zonedWallClock(timeZone, row.startsAt)
  const startMinutes = atRuleTime(row.startsAt, timeZone, row.startMinutes)
    ? row.startMinutes
    : start.hour * MINUTES_PER_HOUR + start.minute
  const minutes = startMinutes - row.importOffsetMin
  const ruleMinutes = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  return atRuleTime(slot, timeZone, ruleMinutes)
}

/** Whether `instant` is the rule's own occurrence: on a rule day, at the series' start time. */
function isRuleSlot(
  instant: Date,
  rule: GoogleSeriesRule,
  bounds: Pick<MappedGoogleSeries, 'startsAt' | 'until' | 'startMinutes' | 'timeZone'>,
): boolean {
  const { startsAt, until, startMinutes, timeZone } = bounds
  const t = instant.getTime()
  if (t < startsAt.getTime() || (until !== null && t > until.getTime())) return false
  return (
    atRuleTime(instant, timeZone, startMinutes) &&
    startsOnRule(rule, zonedWallClock(timeZone, instant))
  )
}

/**
 * The RDATE instants of a timed master: a TZID value in its zone, a `Z` one in
 * UTC, a floating one in the master's zone, and a date-only one (`VALUE=DATE`
 * or a bare date) on that day at the series' start time in the master's zone,
 * as an EXDATE's. A PERIOD carries its own length (`rdate-period`), so it
 * falls back.
 */
function rdatesFor(
  lines: readonly DateLine[],
  zone: string,
  rule: GoogleSeriesRule,
  bounds: Omit<Parameters<typeof isRuleSlot>[2], 'timeZone'>,
  exdates: readonly Date[],
): Outcome<Date[]> {
  const instants = new Set<number>()
  for (const line of lines) {
    const kind = line.params.get('VALUE')?.toUpperCase()
    if (kind === 'PERIOD') return 'rdate-period'
    const tzid = line.params.get('TZID')
    const lineZone = tzid === undefined ? zone : canonicalSeriesTimeZone(tzid)
    if (lineZone === null) return 'malformed'
    for (const value of line.values) {
      const instant = icalInstant(value, lineZone, atStartTime(zone, bounds.startMinutes))
      if (!instant) return 'malformed'
      instants.add(instant.getTime())
    }
  }
  for (const exdate of exdates) instants.delete(exdate.getTime())
  return [...instants]
    .sort((a, b) => a - b)
    .map((ms) => new Date(ms))
    .filter((at) => !isRuleSlot(at, rule, { ...bounds, timeZone: zone }))
}

function wallClockMs(zone: string, instant: Date): number {
  const w = zonedWallClock(zone, instant)
  return Date.UTC(w.year, w.month, w.day, w.hour, w.minute, w.second)
}

function readInstant(value: string | null | undefined): Date | null {
  if (!value) return null
  const instant = new Date(value)
  return Number.isNaN(instant.getTime()) ? null : instant
}

function mapMaster(
  master: GoogleRecurringMaster,
  calendarTimeZone: string,
): Outcome<MappedGoogleSeries> {
  const lines = readLines(master.recurrence ?? [])
  if (failed(lines)) return lines
  if (lines.rrules.length === 0) return 'no-rrule'
  if (lines.rrules.length > 1) return 'several-rrules'

  const start = master.start
  if (!start) return 'malformed'
  if (!start.dateTime) return start.date ? 'all-day' : 'malformed'
  const zone = canonicalSeriesTimeZone(start.timeZone ?? calendarTimeZone)
  if (zone === null) return 'time-zone'
  const startsAt = readInstant(start.dateTime)
  const endsAt = readInstant(master.end?.dateTime)
  if (!startsAt || !endsAt) return 'malformed'
  const durationMin = Math.round(
    (wallClockMs(zone, endsAt) - wallClockMs(zone, startsAt)) / MS_PER_MINUTE,
  )
  if (durationMin <= 0) return 'duration'
  const wall = zonedWallClock(zone, startsAt)
  const startDay: CalendarDay = { year: wall.year, month: wall.month, day: wall.day }
  const startMinutes = wall.hour * MINUTES_PER_HOUR + wall.minute

  const parts = readRuleParts(lines.rrules[0]!)
  if (failed(parts)) return parts
  const freqPart = parts.get('FREQ')
  if (freqPart === undefined) return 'malformed'
  if (SUB_DAILY_FREQS.has(freqPart)) return 'sub-daily'
  const freq = FREQS[freqPart]
  if (freq === undefined) return 'malformed'
  if ([...parts.keys()].some((p) => !READ_PARTS.has(p))) return 'rule-part'
  const interval = parts.get('INTERVAL')
  if (interval !== undefined) {
    const n = positiveInt(interval)
    if (n === null) return 'malformed'
    if (n > 1) return 'interval'
  }
  if (parts.has('BYSETPOS')) return 'bysetpos'

  const rule = ruleFor(freq, parts, startDay)
  if (failed(rule)) return rule
  if (!startsOnRule(rule, startDay)) return 'start-off-rule'
  const until = untilFor(parts, rule, startDay, zone)
  if (failed(until)) return until
  if (until !== null && until < startsAt) return 'until-before-start'
  const exdates = exdatesFor(lines.exdates, zone, startMinutes)
  if (failed(exdates)) return exdates
  const rdates = rdatesFor(lines.rdates, zone, rule, { startsAt, until, startMinutes }, exdates)
  if (failed(rdates)) return rdates

  return { rule, startsAt, startMinutes, durationMin, timeZone: zone, until, exdates, rdates }
}

/**
 * Maps a recurring Google master onto a Cybond series. `calendarTimeZone` is
 * the calendar's zone (`google_import_calendars.time_zone`), used when the
 * master's start has no TZID.
 */
export function mapGoogleRecurrence(
  master: GoogleRecurringMaster,
  calendarTimeZone: string,
): GoogleRruleMapping {
  const outcome = mapMaster(master, calendarTimeZone)
  return failed(outcome)
    ? { kind: 'unsupported', reason: outcome }
    : { kind: 'series', series: outcome }
}
