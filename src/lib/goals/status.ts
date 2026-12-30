import type { AGGREGATIONS, TARGET_KINDS, TARGET_WINDOWS } from '@/db/schema'
import { DAYS_PER_WEEK, ISO_DATE_LENGTH, addDays, daysBetween } from '@/lib/iso-date'
import { localWeekday } from '@/lib/series-generation'
import type { MeasureDimension } from '@/lib/units'

// Goal target status (cybond-specs#39, design §2). Pure and zone-free: the
// caller passes "today" as a local date (`localDateKey(now, zone)`: the viewer's,
// or the owner's when a friend reads shared goals) and every entry carries the
// local date it was logged on, so all bucketing is calendar-date arithmetic on
// `YYYY-MM-DD` strings: no instants, no DST.
// Status is never stored; it is derived here on every read.

export type TargetKind = (typeof TARGET_KINDS)[number]
export type TargetWindow = (typeof TARGET_WINDOWS)[number]
export type Aggregation = (typeof AGGREGATIONS)[number]
export type Comparator = 'gte' | 'lte'

export type TargetStatus =
  'met' | 'missed' | 'on_track' | 'behind' | 'no_data' | 'upcoming' | 'maintained' | 'breached'

/** The stored target, canonical units. */
export interface StatusTarget {
  readonly kind: TargetKind
  readonly window: TargetWindow
  readonly aggregation: Aggregation
  /** reach | checkpoint only. */
  readonly comparator: Comparator | null
  /** Threshold, signed delta (change) or range low. */
  readonly value: number
  readonly valueHi: number | null
  readonly baseline: number | null
  readonly startsOn: string | null
  readonly dueOn: string | null
}

export interface StatusGoal {
  readonly startedOn: string
  readonly targetDate: string | null
}

export interface StatusEntry {
  /** Canonical; done = 0 | 1. */
  readonly value: number
  readonly localDate: string
  readonly occurredAt: Date
  readonly createdAt: Date
}

export interface StatusInput {
  readonly target: StatusTarget
  readonly dimension: MeasureDimension
  readonly goal: StatusGoal
  readonly entries: readonly StatusEntry[]
  /** The local date to judge on, `YYYY-MM-DD`: the owner's when a friend reads. */
  readonly today: string
}

/** One chart point: an entry (entry window) or a period (day/week/month). */
export interface StatusPeriod {
  readonly start: string
  readonly end: string
  /** Null only for an empty period of a non-accumulating aggregation (never emitted). */
  readonly value: number | null
  /**
   * Null when not judged: the unfinished current period, a maintain target's
   * leading one, a truncated period that would trivially pass a lenient target,
   * or a lenient running value still under its limit before the span is over.
   */
  readonly passed: boolean | null
  readonly partial: boolean
}

export interface PeriodHistory {
  readonly passed: number
  readonly judged: number
}

export interface TargetStatusResult {
  readonly status: TargetStatus
  /** 0-1. */
  readonly progress: number
  readonly current: number | null
  /** The pace line's value today, when there is one. */
  readonly expected: number | null
  /**
   * The value the pace check compares against today: the pace line less its
   * tolerance for "at least", plus it for "at most". Null with no pace, or for a
   * running limit whose baseline already fails it, since a pace from there would
   * point past the limit itself (#238).
   */
  readonly paceBound: number | null
  readonly metOn: string | null
  readonly periods: readonly StatusPeriod[]
  /** Judged complete periods (bucketed maintain targets only). */
  readonly history: PeriodHistory | null
  /**
   * The days of a closed period that had no entries and was not judged, because
   * an empty period can only fail: nothing logged would have passed it (#229).
   * Set only when logging a 0 there would count: never once a target is met,
   * nor for a truncated period a lenient target never meets in. A bucketed
   * achievement target names its latest such period, a maintain target its last
   * whole one, and a running total (entry window) its span once the due date
   * passed with nothing logged. Null otherwise.
   */
  readonly unlogged: UnloggedDays | null
  /**
   * A whole period after the first judged one went unjudged (empty), so the
   * history counts logged periods only (bucketed maintain targets only).
   */
  readonly skipped: boolean
}

/** The first and last day (inclusive) on which a logged 0 would settle an unlogged target. */
export interface UnloggedDays {
  readonly start: string
  readonly end: string
}

/** Fraction of the total change a reading may lag the pace line and still be on track. */
export const PACE_TOLERANCE = 0.1
/** Maintain targets on the entry window: progress is the pass rate of this many entries. */
export const PASS_RATE_ENTRIES = 10
/** Maintain targets with a non-accumulating aggregation: the pass rate of this many periods. */
export const PASS_RATE_PERIODS = 4

const RELATIVE_EPS = 1e-9
const DONE_THRESHOLD = 0.5
const ACHIEVEMENT_KINDS: ReadonlySet<TargetKind> = new Set(['reach', 'change', 'checkpoint'])

// ── Calendar dates ───────────────────────────────────────────────────────────

interface CalendarDate {
  readonly year: number
  readonly month: number // 0-based
  readonly day: number
}

function parseDate(date: string): CalendarDate {
  return {
    year: Number(date.slice(0, 4)),
    month: Number(date.slice(5, 7)) - 1,
    day: Number(date.slice(8, 10)),
  }
}

function formatDate({ year, month, day }: CalendarDate): string {
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, ISO_DATE_LENGTH)
}

function maxDate(a: string, b: string): string {
  return a > b ? a : b
}

function minDate(a: string, b: string): string {
  return a < b ? a : b
}

/** A period's first and last dates. */
interface Period {
  readonly start: string
  readonly end: string
}

/**
 * The period of `window` holding `date`: the date itself, its Sunday-Saturday
 * week (as habits' weekly fit), or its calendar month. Not for `entry`.
 */
export function periodOf(window: Exclude<TargetWindow, 'entry'>, date: string): Period {
  if (window === 'day') return { start: date, end: date }
  const { year, month, day } = parseDate(date)
  if (window === 'week') {
    const start = addDays(date, -localWeekday(year, month, day))
    return { start, end: addDays(start, DAYS_PER_WEEK - 1) }
  }
  // Day 0 of the next month is this month's last day.
  return {
    start: formatDate({ year, month, day: 1 }),
    end: formatDate({ year, month: month + 1, day: 0 }),
  }
}

// ── Comparison and aggregation ───────────────────────────────────────────────

function eps(threshold: number): number {
  return RELATIVE_EPS * Math.max(1, Math.abs(threshold))
}

/**
 * Whether `v` meets a threshold, inclusive, with a relative epsilon so a value
 * entered in miles and converted equals a threshold entered in miles.
 */
export function meets(v: number, cmp: Comparator | 'range', t: number, hi?: number): boolean {
  if (cmp === 'gte') return v >= t - eps(t)
  if (cmp === 'lte') return v <= t + eps(t)
  const top = hi as number
  return v >= t - eps(t) && v <= top + eps(top)
}

function byOccurrence(a: StatusEntry, b: StatusEntry): number {
  if (a.localDate !== b.localDate) return a.localDate < b.localDate ? -1 : 1
  return (
    a.occurredAt.getTime() - b.occurredAt.getTime() || a.createdAt.getTime() - b.createdAt.getTime()
  )
}

/**
 * Whether an entry adds to a count: a done measure's done entries, any other
 * measure's entries above 0. A logged 0 means nothing happened: it still marks
 * its period as logged, but counts for nothing.
 */
function counts(dimension: MeasureDimension, v: number): boolean {
  return dimension === 'done' ? v >= DONE_THRESHOLD : v > 0
}

/** The aggregate of entries in order; null when empty and not sum/count. */
function aggregate(
  aggregation: Aggregation,
  dimension: MeasureDimension,
  entries: readonly StatusEntry[],
): number | null {
  const values = entries.map((e) => e.value)
  if (aggregation === 'count') return values.filter((v) => counts(dimension, v)).length
  if (aggregation === 'sum') return values.reduce((total, v) => total + v, 0)
  const last = values.at(-1)
  if (last === undefined) return null
  if (aggregation === 'latest') return last
  if (aggregation === 'min') return Math.min(...values)
  if (aggregation === 'max') return Math.max(...values)
  return values.reduce((total, v) => total + v, 0) / values.length
}

/**
 * The aggregate after each entry in order (the entry window's sequence): the
 * latest reading, the best so far, the running total. Linear in the entries.
 */
function runningValues(
  aggregation: Aggregation,
  dimension: MeasureDimension,
  entries: readonly StatusEntry[],
): { readonly localDate: string; readonly value: number }[] {
  let sum = 0
  let count = 0
  let min = Infinity
  let max = -Infinity
  return entries.map((e, i) => {
    sum += e.value
    if (counts(dimension, e.value)) count += 1
    min = Math.min(min, e.value)
    max = Math.max(max, e.value)
    const byAggregation: Readonly<Record<Aggregation, number>> = {
      latest: e.value,
      sum,
      count,
      min,
      max,
      avg: sum / (i + 1),
    }
    return { localDate: e.localDate, value: byAggregation[aggregation] }
  })
}

type Direction = 'rising' | 'falling' | 'none'

/** How a period's aggregate can move as entries are added (values are >= 0). */
function directionOf(aggregation: Aggregation): Direction {
  if (aggregation === 'sum' || aggregation === 'count' || aggregation === 'max') return 'rising'
  if (aggregation === 'min') return 'falling'
  return 'none'
}

/**
 * Lenient: fewer days or entries make the target easier to meet (a rising
 * aggregate judged lte, a falling one gte), so a short reading may fail but
 * never meet. Strict is the reverse: a short reading may meet but never fail.
 */
function leniencyOf(aggregation: Aggregation, cmp: Comparator): 'lenient' | 'strict' | 'none' {
  const direction = directionOf(aggregation)
  if (direction === 'none') return 'none'
  return (direction === 'rising') === (cmp === 'lte') ? 'lenient' : 'strict'
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x))
}

function passRate(passes: readonly boolean[]): number {
  return passes.length === 0 ? 0 : passes.filter(Boolean).length / passes.length
}

// ── Span and periods ─────────────────────────────────────────────────────────

interface Span {
  readonly start: string
  readonly due: string | null
  /** The last date entries count on: min(due, today). */
  readonly last: string
}

function spanOf(target: StatusTarget, goal: StatusGoal, today: string): Span {
  const start = target.startsOn ?? goal.startedOn
  const due = target.dueOn ?? goal.targetDate
  return { start, due, last: due === null ? today : minDate(due, today) }
}

interface Bucket {
  readonly start: string
  readonly end: string
  readonly value: number | null
  /** No entries fell in it (a logged 0 is an entry). */
  readonly empty: boolean
}

/** A maintain target's periods: only whole ones are judged. */
interface Buckets {
  /** Whole periods inside the span and over before today, oldest first. */
  readonly complete: readonly Bucket[]
  /** The period holding today, when it starts inside the span and today is not past due. */
  readonly current: Bucket | null
  /** A period that began before the span start: shown, never judged. */
  readonly leading: Bucket | null
  /** The first period start on or after the span start. */
  readonly firstStart: string
}

type Bucketer = (start: string, end: string) => Bucket

function bucketer(
  aggregation: Aggregation,
  dimension: MeasureDimension,
  entries: readonly StatusEntry[],
): Bucketer {
  return (start, end) => {
    const inside = entries.filter((e) => e.localDate >= start && e.localDate <= end)
    return {
      start,
      end,
      value: aggregate(aggregation, dimension, inside),
      empty: inside.length === 0,
    }
  }
}

/**
 * An empty period can only fail (#229): when nothing logged would pass, it is
 * no data rather than a pass, so it is neither judged nor charted.
 */
function unloggedPass(bucket: Bucket, passes: (v: number) => boolean): boolean {
  return bucket.empty && bucket.value !== null && passes(bucket.value)
}

function bucketize(
  window: Exclude<TargetWindow, 'entry'>,
  aggregation: Aggregation,
  dimension: MeasureDimension,
  entries: readonly StatusEntry[],
  span: Span,
  today: string,
): Buckets {
  const startPeriod = periodOf(window, span.start)
  const firstStart = startPeriod.start === span.start ? span.start : addDays(startPeriod.end, 1)
  const bucket = bucketer(aggregation, dimension, entries)

  const complete: Bucket[] = []
  let current: Bucket | null = null
  for (let start = firstStart; start <= span.last;) {
    const { end } = periodOf(window, start)
    if (end < today && end <= span.last) complete.push(bucket(start, end))
    // The loop never passes `span.last`, so this is today's period, not yet past due.
    else if (span.last === today && end >= today) current = bucket(start, end)
    start = addDays(end, 1)
  }
  const leading =
    startPeriod.start < span.start && span.start <= span.last
      ? bucket(startPeriod.start, startPeriod.end)
      : null
  return { complete, current, leading, firstStart }
}

/** An achievement period; truncated when the span start or the due date cuts it short. */
interface AchievementBucket extends Bucket {
  readonly truncated: boolean
}

/** An achievement target's closed periods and the one still open, if any. */
interface AchievementSplit {
  readonly closed: AchievementBucket[]
  readonly current: Bucket | null
}

/**
 * An achievement target's periods (design §2.3). Unlike a maintain target's,
 * every entry from the span start counts, so the leading partial period is
 * one of them, and the period holding the due date ends at the due date:
 * once that is over the period is final, so a pass in it stays met. A
 * truncated period of a lenient target is judged only when it fails
 * (`achievementPoints`).
 */
function achievementBuckets(
  window: Exclude<TargetWindow, 'entry'>,
  aggregation: Aggregation,
  dimension: MeasureDimension,
  entries: readonly StatusEntry[],
  span: Span,
  today: string,
): AchievementSplit {
  const bucket = bucketer(aggregation, dimension, entries)
  const closed: AchievementBucket[] = []
  let current: Bucket | null = null
  for (let start = periodOf(window, span.start).start; start <= span.last;) {
    const { end } = periodOf(window, start)
    const last = span.due === null ? end : minDate(end, span.due)
    // Only today's period can end on or after today, and only while not past due.
    if (last < today) {
      closed.push({ ...bucket(start, last), truncated: start < span.start || last < end })
    } else current = bucket(start, last)
    start = addDays(end, 1)
  }
  return { closed, current }
}

function toPeriod(bucket: Bucket, passed: boolean | null, partial: boolean): StatusPeriod {
  return { start: bucket.start, end: bucket.end, value: bucket.value, passed, partial }
}

/** Fraction of the current period already over: on its first day, 0. */
function elapsedFraction(bucket: Bucket, today: string): number {
  return daysBetween(bucket.start, today) / (daysBetween(bucket.start, bucket.end) + 1)
}

const UPCOMING: TargetStatusResult = {
  status: 'upcoming',
  progress: 0,
  current: null,
  expected: null,
  paceBound: null,
  metOn: null,
  periods: [],
  history: null,
  unlogged: null,
  skipped: false,
}

// ── Achievement kinds: reach, change, checkpoint ─────────────────────────────

interface Point {
  readonly date: string
  readonly start: string
  readonly end: string
  readonly value: number
  readonly partial: boolean
  /** False for a truncated period a lenient target shows but never counts. */
  readonly judged: boolean
  /**
   * False for a lenient running value before its span is over: it reads as
   * the current value and can fail, but a pass there is not yet a meet.
   */
  readonly mayMeet: boolean
}

interface Points {
  readonly points: Point[]
  readonly partial: Bucket | null
  /** A closed period a logged 0 would meet in was empty and dropped as no data. */
  readonly unlogged: UnloggedDays | null
  /** An entry-window lenient target: once its running value fails, it is final. */
  readonly failsForGood: boolean
}

interface Threshold {
  readonly t: number
  readonly cmp: Comparator
}

function achievementThreshold(target: StatusTarget): Threshold {
  if (target.kind === 'change') {
    return { t: (target.baseline as number) + target.value, cmp: target.value < 0 ? 'lte' : 'gte' }
  }
  return { t: target.value, cmp: target.comparator as Comparator }
}

/** A running limit's side: a ceiling ("at most") or a floor ("at least"). */
export type RunningLimit = 'ceiling' | 'floor'

/**
 * A running limit: an achievement target on the entry window judged leniently
 * (a running total "at most" is a ceiling, a lowest "at least" a floor). It can
 * fail at any time but meets only once its span is over, and its progress reads
 * 1 until it fails. Null for every other target.
 */
export function runningLimitOf(target: StatusTarget): RunningLimit | null {
  if (target.window !== 'entry' || !ACHIEVEMENT_KINDS.has(target.kind)) return null
  const { cmp } = achievementThreshold(target)
  if (leniencyOf(target.aggregation, cmp) !== 'lenient') return null
  return cmp === 'lte' ? 'ceiling' : 'floor'
}

/**
 * A limit's side (#238): a running limit (`runningLimitOf`), or a windowed "at
 * most" (a daily, weekly or monthly `below`, or a bucketed achievement judged
 * "at most") whose period value can only rise, so its cap is used up. Null for
 * every other target, an "at most" average or lowest and a windowed floor included.
 */
export function limitOf(target: StatusTarget): RunningLimit | null {
  if (target.window === 'entry') return runningLimitOf(target)
  const cmp = capComparator(target)
  return cmp === 'lte' && leniencyOf(target.aggregation, cmp) === 'lenient' ? 'ceiling' : null
}

function capComparator(target: StatusTarget): Comparator | null {
  if (target.kind === 'below') return 'lte'
  return ACHIEVEMENT_KINDS.has(target.kind) ? achievementThreshold(target).cmp : null
}

/** How much of a ceiling's cap is used (#238). */
export interface CapUse {
  /** The share used, at most 1: 2 of 3 is 2/3. */
  readonly share: number
  /** The value used, canonical: the one the share, the status and the reading all read. */
  readonly used: number
  /** The value used is within the cap. */
  readonly under: boolean
}

/** What `capUseOf` and `limitStatus` read: the whole status input. */
export interface CapInput extends StatusInput {}

/**
 * A windowed limit's entries in the period holding the span's last day (today
 * while it runs, else its due date), from the span start to that day. A period
 * the due date cuts short counts up to the due date, though never judged whole.
 */
function lastPeriodEntries({ target, goal, entries, today }: CapInput): StatusEntry[] {
  const span = spanOf(target, goal, today)
  const period = periodOf(target.window as Exclude<TargetWindow, 'entry'>, span.last)
  const from = maxDate(period.start, span.start)
  return entries.filter((e) => e.localDate >= from && e.localDate <= span.last)
}

/**
 * The value a ceiling's use is read from: a running total's current value; a
 * windowed limit's value in the period holding the span's last day, 0 when
 * nothing was logged there.
 */
function usedOf(input: CapInput, result: TargetStatusResult): number {
  const { target, dimension } = input
  if (target.window === 'entry') return result.current ?? 0
  // A ceiling's aggregation (sum, count or max) does not depend on entry order.
  return aggregate(target.aggregation, dimension, lastPeriodEntries(input)) ?? 0
}

/**
 * The share of a ceiling's cap used; null for any target that is not a
 * ceiling, and for one that has not started, which has used nothing (#238).
 */
export function capUseOf(input: CapInput, result: TargetStatusResult): CapUse | null {
  if (limitOf(input.target) !== 'ceiling' || result.status === 'upcoming') return null
  const used = usedOf(input, result)
  const cap =
    input.target.kind === 'below' ? input.target.value : achievementThreshold(input.target).t
  // A cap of 0 or less is used up by anything over it.
  const share = cap <= 0 ? Number(used > cap) : Math.min(1, used / cap)
  return { share, used, under: meets(used, 'lte', cap) }
}

/**
 * The status a target shows, on its card and in its goal (#238). A ceiling
 * within its cap is on track whatever its pace. A windowed one, while its span
 * runs, is judged by the period holding today alone: over its cap it is missed
 * for the rest of that period, under it on track (once anything is logged
 * there), and the next period starts afresh. Every other target, and any
 * ceiling over its cap otherwise, shows the status as judged.
 */
export function limitStatus(input: CapInput, result: TargetStatusResult): TargetStatus {
  const use = capUseOf(input, result)
  if (use === null) return result.status
  const { target, goal, today } = input
  const due = spanOf(target, goal, today).due
  if (target.window !== 'entry' && (due === null || today <= due)) {
    if (!use.under) return 'missed'
    // While the span runs, its last day is today.
    const logged = lastPeriodEntries(input).length > 0
    return result.status === 'no_data' && !logged ? 'no_data' : 'on_track'
  }
  return use.under && result.status === 'behind' ? 'on_track' : result.status
}

function achievementPoints(input: StatusInput, span: Span, inSpan: readonly StatusEntry[]): Points {
  const { target, dimension, today } = input
  const { t, cmp } = achievementThreshold(target)
  const leniency = leniencyOf(target.aggregation, cmp)
  const lenient = leniency === 'lenient'
  // The due date is over: the span is complete and its last readings are final.
  const closedOn = span.due !== null && today > span.due ? span.due : null
  const passes = (v: number): boolean => meets(v, cmp, t)
  if (target.window === 'entry') {
    // A lenient running value (a total judged "at most") would be met by its
    // first entry: it can fail at any time but meets only once the span is over.
    const running = runningValues(target.aggregation, dimension, inSpan)
    const points = running.map((p, i) => {
      const meetsOnDue = lenient && closedOn !== null && i === running.length - 1
      return {
        date: meetsOnDue ? closedOn : p.localDate,
        start: p.localDate,
        end: p.localDate,
        value: p.value,
        partial: false,
        judged: true,
        mayMeet: !lenient || meetsOnDue,
      }
    })
    // Over with nothing logged: a logged 0 would meet it on the due date.
    const unlogged =
      lenient && closedOn !== null && running.length === 0 && passes(0)
        ? { start: span.start, end: closedOn }
        : null
    return { points, partial: null, unlogged, failsForGood: lenient }
  }
  const { closed, current } = achievementBuckets(
    target.window,
    target.aggregation,
    dimension,
    inSpan,
    span,
    today,
  )
  // Strict: more days can only help, so a short period reads true early.
  // Lenient: fewer days make the target easier, so a truncated period may fail
  // but never meet, unless the span is over and held no whole period at all.
  const onlyTruncated = closedOn !== null && closed.every((b) => b.truncated)
  // Whether a pass in this period would count toward the target.
  const mayPass = (b: AchievementBucket): boolean => !(lenient && b.truncated && !onlyTruncated)
  const points: Point[] = closed.flatMap((b) => {
    if (b.value === null || unloggedPass(b, passes)) return []
    const judged = mayPass(b) || !passes(b.value)
    return [
      {
        date: b.end,
        start: b.start,
        end: b.end,
        value: b.value,
        partial: !judged,
        judged,
        mayMeet: true,
      },
    ]
  })
  // A logged 0 in an empty period would pass, so it is worth asking for only if
  // that pass would count: a lenient target logged only in its cut periods
  // points at its latest empty whole one. Entries before the span start do not
  // count, so a period cut by it is named from the start on.
  const empty = closed.findLast((b) => unloggedPass(b, passes) && mayPass(b))
  const unlogged =
    empty === undefined ? null : { start: maxDate(empty.start, span.start), end: empty.end }
  const shown = current !== null && current.value !== null ? current : null
  if (shown !== null && leniency === 'strict' && passes(shown.value as number)) {
    points.push({
      date: today,
      start: shown.start,
      end: shown.end,
      value: shown.value as number,
      partial: true,
      judged: true,
      mayMeet: true,
    })
    return { points, partial: null, unlogged, failsForGood: false }
  }
  return { points, partial: shown, unlogged, failsForGood: false }
}

function achievementStatus(
  input: StatusInput,
  span: Span,
  inSpan: readonly StatusEntry[],
): TargetStatusResult {
  const { target, today } = input
  const { t, cmp } = achievementThreshold(target)
  const found = achievementPoints(input, span, inSpan)
  const { points: shown, partial, failsForGood } = found
  const passedOf = (p: Point): boolean | null => {
    if (!p.judged) return null
    if (!meets(p.value, cmp, t)) return false
    return p.mayMeet ? true : null
  }
  const periods: StatusPeriod[] = shown.map((p) => ({
    start: p.start,
    end: p.end,
    value: p.value,
    passed: passedOf(p),
    partial: p.partial,
  }))
  if (partial !== null) periods.push(toPeriod(partial, null, true))

  const points = shown.filter((p) => p.judged)
  const metPoint = points.find((p) => p.mayMeet && meets(p.value, cmp, t))
  const metOn = metPoint?.date ?? null
  // Met is sticky: a logged 0 can no longer change anything.
  const unlogged = metOn === null ? found.unlogged : null
  const first = points[0]
  const last = points.at(-1)
  if (first === undefined || last === undefined) {
    return {
      status: 'no_data',
      progress: 0,
      current: null,
      expected: null,
      paceBound: null,
      metOn,
      periods,
      history: null,
      unlogged,
      skipped: false,
    }
  }
  const b = target.baseline ?? first.value
  const c = last.value
  // A running limit is not "nearly done" when nearly spent: like a 0 low end it
  // reads 1 until it fails, then 0, so a broken limit never lifts the goal.
  const progress = failsForGood
    ? Number(meets(c, cmp, t))
    : t === b
      ? 0
      : clamp01((c - b) / (t - b))
  const base = {
    current: c,
    paceBound: null,
    metOn,
    periods,
    history: null,
    unlogged,
    skipped: false,
  }
  if (metOn !== null) return { ...base, status: 'met', progress: 1, expected: null }
  const over = span.due !== null && today > span.due
  if (over || (failsForGood && !meets(c, cmp, t))) {
    return { ...base, status: 'missed', progress, expected: null }
  }
  if (span.due === null) {
    // A lenient running value still under its limit is on track: it has not failed.
    const noWorse = failsForGood || meets(c, cmp, b)
    return { ...base, status: noWorse ? 'on_track' : 'behind', progress, expected: null }
  }
  // A due date on the start day puts the pace line at the target already.
  const length = daysBetween(span.start, span.due)
  const expected = length === 0 ? t : b + ((t - b) * daysBetween(span.start, today)) / length
  const tol = PACE_TOLERANCE * Math.abs(t - b)
  const bound = cmp === 'gte' ? expected - tol : expected + tol
  const onPace = cmp === 'gte' ? c >= bound : c <= bound
  // A running limit whose baseline already fails would read a pace past its own limit.
  const paceBound = failsForGood && !meets(b, cmp, t) ? null : bound
  return { ...base, status: onPace ? 'on_track' : 'behind', progress, expected, paceBound }
}

// ── Maintain kinds: above, below, range ──────────────────────────────────────

function maintainPasses(target: StatusTarget, v: number): boolean {
  if (target.kind === 'above') return meets(v, 'gte', target.value)
  if (target.kind === 'below') return meets(v, 'lte', target.value)
  return meets(v, 'range', target.value, target.valueHi as number)
}

function entryMaintainStatus(
  target: StatusTarget,
  inSpan: readonly StatusEntry[],
): TargetStatusResult {
  const periods = inSpan.map((e) => ({
    start: e.localDate,
    end: e.localDate,
    value: e.value,
    passed: maintainPasses(target, e.value),
    partial: false,
  }))
  const latest = periods.at(-1)
  const progress = passRate(periods.slice(-PASS_RATE_ENTRIES).map((p) => p.passed))
  return {
    status: latest === undefined ? 'no_data' : latest.passed ? 'maintained' : 'breached',
    progress,
    current: latest?.value ?? null,
    expected: null,
    paceBound: null,
    metOn: null,
    periods,
    history: null,
    unlogged: null,
    skipped: false,
  }
}

interface EarlyRead {
  readonly decided: 'pass' | 'fail' | null
  /** Rising with a lower bound: a pace applies. */
  readonly paced: boolean
}

/** Whether the unfinished period is already decided, given how its aggregate can move. */
function earlyRead(target: StatusTarget, direction: Direction, v: number | null): EarlyRead {
  const lo = target.value
  const hi = target.valueHi as number
  const paced = direction === 'rising' && target.kind !== 'below'
  if (v === null) return { decided: null, paced }
  if (direction === 'rising') {
    if (target.kind === 'above') return { decided: meets(v, 'gte', lo) ? 'pass' : null, paced }
    // below, or a range's top: once over, adding entries cannot bring it back.
    const top = target.kind === 'below' ? lo : hi
    return { decided: meets(v, 'lte', top) ? null : 'fail', paced }
  }
  // Falling (min).
  if (target.kind === 'below' && meets(v, 'lte', lo)) return { decided: 'pass', paced }
  if (target.kind !== 'below' && !meets(v, 'gte', lo)) return { decided: 'fail', paced }
  return { decided: null, paced }
}

/** How far a rising period has come toward its low end; a 0 low end is met unless already failed. */
function pacedProgress(lo: number, partial: number, read: EarlyRead): number {
  if (lo <= 0) return read.decided === 'fail' ? 0 : 1
  return clamp01(partial / lo)
}

function bucketMaintainStatus(
  input: StatusInput,
  span: Span,
  inSpan: readonly StatusEntry[],
): TargetStatusResult {
  const { target, dimension, today } = input
  const window = target.window as Exclude<TargetWindow, 'entry'>
  const buckets = bucketize(window, target.aggregation, dimension, inSpan, span, today)
  const passes = (v: number): boolean => maintainPasses(target, v)
  const isJudged = (b: Bucket): b is Bucket & { readonly value: number } =>
    b.value !== null && !unloggedPass(b, passes)
  const judged = buckets.complete.flatMap((b) =>
    isJudged(b) ? [{ bucket: b, passed: passes(b.value) }] : [],
  )
  const lastComplete = buckets.complete.at(-1)
  const firstJudged = buckets.complete.findIndex(isJudged)
  const skipped = firstJudged >= 0 && judged.length < buckets.complete.length - firstJudged
  const history = { passed: judged.filter((j) => j.passed).length, judged: judged.length }
  const periods: StatusPeriod[] = judged.map((j) => toPeriod(j.bucket, j.passed, false))
  const { leading } = buckets
  // Over and empty, it is no data like any other closed period nothing logged would pass.
  const leadingUnlogged = leading !== null && leading.end < today && unloggedPass(leading, passes)
  if (leading !== null && leading.value !== null && !leadingUnlogged) {
    periods.unshift(toPeriod(leading, null, true))
  }
  const current = buckets.current
  if (current !== null && current.value !== null) periods.push(toPeriod(current, null, true))

  const lastJudged = judged.at(-1)
  const periodProgress = passRate(judged.slice(-PASS_RATE_PERIODS).map((j) => j.passed))
  const fromHistory: TargetStatusResult = {
    status: lastJudged === undefined ? 'no_data' : lastJudged.passed ? 'maintained' : 'breached',
    progress: periodProgress,
    // An empty current period has no reading: an earlier period's value is not this one's.
    current: current === null ? (lastJudged?.bucket.value ?? null) : current.value,
    expected: null,
    paceBound: null,
    metOn: null,
    periods,
    history,
    unlogged:
      lastComplete !== undefined && unloggedPass(lastComplete, passes)
        ? { start: lastComplete.start, end: lastComplete.end }
        : null,
    skipped,
  }
  if (today < buckets.firstStart) {
    return {
      ...fromHistory,
      status: 'upcoming',
      progress: 0,
      current: buckets.leading?.value ?? null,
    }
  }
  const direction = directionOf(target.aggregation)
  if (current === null || direction === 'none') return fromHistory

  const read = earlyRead(target, direction, current.value)
  // An empty max period has no value, and a 0 low end would read it as met:
  // it claims nothing, so the history speaks.
  if (current.value === null && read.paced && target.value <= 0) return fromHistory
  const f = elapsedFraction(current, today)
  const partial = current.value ?? 0
  const expected = read.paced ? target.value * f : null
  const progress = read.paced ? pacedProgress(target.value, partial, read) : periodProgress
  const base = { ...fromHistory, current: current.value, expected, progress }
  if (read.decided === 'pass') return { ...base, status: 'maintained' }
  if (read.decided === 'fail') return { ...base, status: 'breached' }
  if (!read.paced) return { ...base, status: 'on_track' }
  const onPace = partial >= target.value * (f - PACE_TOLERANCE)
  return { ...base, status: onPace ? 'on_track' : 'behind' }
}

// ── Entry point ──────────────────────────────────────────────────────────────

/** A target's status, progress and chart series from its entries and today. */
export function computeTargetStatus(input: StatusInput): TargetStatusResult {
  const { target, goal, today } = input
  const span = spanOf(target, goal, today)
  if (span.start > today) return UPCOMING
  const inSpan = input.entries
    .filter((e) => e.localDate >= span.start && e.localDate <= span.last)
    .toSorted(byOccurrence)
  if (ACHIEVEMENT_KINDS.has(target.kind)) return achievementStatus(input, span, inSpan)
  if (target.window === 'entry') return entryMaintainStatus(target, inSpan)
  return bucketMaintainStatus(input, span, inSpan)
}

// ── Goal roll-up (§2.5) ──────────────────────────────────────────────────────

/** Worst first; `maintained` and `met` rank equal. */
const SEVERITY: Readonly<Record<TargetStatus, number>> = {
  breached: 0,
  missed: 1,
  behind: 2,
  no_data: 3,
  upcoming: 4,
  on_track: 5,
  maintained: 6,
  met: 6,
}

/** One target as its goal sees it: build it with `rollUpTarget`. */
export interface RollUpTarget {
  readonly kind: TargetKind
  /** `limitOf(target)`: a limit's progress is no part of the goal's. */
  readonly limit: RunningLimit | null
  /** Its status as `limitStatus` reads it, the one its card shows. */
  readonly result: TargetStatusResult
}

export interface RollUpInput {
  readonly kind: 'ongoing' | 'milestone'
  readonly targetDate: string | null
  readonly today: string
  /** The done event's completion; null when the goal has none. */
  readonly doneEventCompleted: boolean | null
  readonly targets: readonly RollUpTarget[]
}

export interface GoalRollUp {
  readonly status: TargetStatus
  /** Null when the goal has no target but limits: a held limit is not progress (#238). */
  readonly progress: number | null
}

/** A target as its goal rolls it up: its limit side and the status its card shows (#238). */
export function rollUpTarget(input: CapInput, result: TargetStatusResult): RollUpTarget {
  const status = limitStatus(input, result)
  return { kind: input.target.kind, limit: limitOf(input.target), result: { ...result, status } }
}

/**
 * The status a target lends its goal: the one its card shows, except that a
 * running floor not yet broken counts as on track whatever its pace (#238).
 */
function rolledStatus(target: RollUpTarget): TargetStatus {
  return target.limit === 'floor' && target.result.status === 'behind'
    ? 'on_track'
    : target.result.status
}

/**
 * A goal's headline status (the worst its targets lend it) and progress: the
 * mean of its non-limit targets' (1 when met), or null when it has none.
 */
export function rollUpGoal(input: RollUpInput): GoalRollUp {
  const { targets } = input
  const counted = targets.filter((t) => t.limit === null)
  const progress =
    counted.length === 0
      ? null
      : counted.reduce((total, t) => total + t.result.progress, 0) / counted.length
  if (targets.length === 0) return { status: 'no_data', progress }
  if (input.kind === 'milestone') {
    const achievements = targets.filter((t) => ACHIEVEMENT_KINDS.has(t.kind))
    const met =
      input.doneEventCompleted === true ||
      (input.doneEventCompleted === null &&
        achievements.length > 0 &&
        achievements.every((t) => t.result.status === 'met'))
    if (met) return { status: 'met', progress: progress === null ? null : 1 }
    if (input.targetDate !== null && input.today > input.targetDate) {
      return { status: 'missed', progress }
    }
  }
  const worst = targets.map(rolledStatus).reduce((a, b) => (SEVERITY[b] < SEVERITY[a] ? b : a))
  // An ongoing goal is never met as a whole: its targets carry that.
  return { status: worst === 'met' ? 'maintained' : worst, progress }
}
