import { isCounting } from '@/lib/goals/builder'
import {
  capUseOf,
  computeTargetStatus,
  limitStatus,
  rollUpGoal,
  rollUpTarget,
  runningLimitOf,
  type Aggregation,
  type CapUse,
  type GoalRollUp,
  type RunningLimit,
  type StatusPeriod,
  type TargetStatus,
  type TargetStatusResult,
  type TargetWindow,
} from '@/lib/goals/status'
import {
  formatMeasureValue,
  fromCanonical,
  roundForDisplay,
  unitLabel,
  type MeasureDimension,
  type UnitPrefs,
} from '@/lib/units'
import { daysBetween } from '@/lib/iso-date'
import type { EntryUnit, GoalKind } from '@/lib/schemas/goals'
import type { OwnerGoal, OwnerMeasure, OwnerTarget } from '@/server/queries/goals'

// Goal page view models (cybond-specs#39). Pure: the owner's goal, its
// measures and "today" in; every string the list and detail pages show out,
// in the owner's units. Values stay canonical until formatted here.

export const STATUS_LABEL: Readonly<Record<TargetStatus, string>> = {
  met: 'Met',
  missed: 'Missed',
  on_track: 'On track',
  behind: 'Behind',
  no_data: 'No data yet',
  upcoming: 'Upcoming',
  maintained: 'Maintained',
  breached: 'Breached',
}

/** Tone-as-text tokens only (AA in both themes; see testing-and-qa.md). */
export const STATUS_TONE_CLASS: Readonly<Record<TargetStatus, string>> = {
  met: 'text-success-text',
  maintained: 'text-success-text',
  on_track: 'text-success-text',
  behind: 'text-warning-text',
  missed: 'text-destructive-text',
  breached: 'text-destructive-text',
  no_data: 'text-muted-foreground',
  upcoming: 'text-muted-foreground',
}

export interface ChartPoint {
  readonly start: string
  readonly label: string
  /** In the owner's display unit. */
  readonly value: number
  /**
   * Null when not judged: an unfinished period, a maintain target's leading
   * partial one, a truncated period that would trivially pass a lenient target,
   * or a lenient running value still under its limit before the span is over.
   */
  readonly passed: boolean | null
  /** The period is still running: it ends today or later. */
  readonly inProgress: boolean
}

/** A checkpoint on a milestone's chart: its due date and the value it asks for. */
export interface ChartMarker {
  readonly date: string
  readonly dateLabel: string
  readonly label: string
  /** In the owner's display unit, on the chart's own y axis. */
  readonly value: number
  /** The value with its unit: "10 km". */
  readonly amount: string
}

/** The time axis of a milestone's entry chart: x runs from `start` to `end` by date. */
export interface ChartTimeline {
  readonly start: string
  readonly end: string
  readonly targetDate: string
  readonly targetDateLabel: string
  /** The goal's checkpoints on this chart's measure, by due date. */
  readonly checkpoints: readonly ChartMarker[]
}

export interface ChartModel {
  /** Bars for day/week/month periods, points for entries. */
  readonly shape: 'points' | 'bars'
  readonly unit: string
  /** The target as a line (hi null) or a band, in the display unit. */
  readonly line: { readonly lo: number; readonly hi: number | null }
  readonly points: readonly ChartPoint[]
  /** Set on a milestone's entry-window chart only; without it points are spaced evenly. */
  readonly timeline?: ChartTimeline
  /**
   * Set on an achievement target's entry chart: its dots take the target's
   * status, because an entry short of the target is progress, not a miss.
   * A maintain target's entries each pass or breach on their own.
   */
  readonly pointStatus?: TargetStatus
}

export interface TargetView {
  readonly id: string
  readonly label: string
  readonly measureId: string
  readonly measureName: string
  readonly status: TargetStatus
  /**
   * The bar's fill: the target's progress, or for an "at most" limit (`limitOf`:
   * running, or a daily, weekly or monthly one) the share of it used ("2 of 3"
   * fills 67%), since a held limit is not progress (#238).
   */
  readonly progressPercent: number
  /**
   * Beside the status word: "60% there"; "67% used" for an "at most" limit;
   * "Above the floor" for a running floor not yet settled, whose progress
   * reads 100% until it fails, so it is never shown as all the way there (#238).
   */
  readonly progressLabel: string
  /** An "at most" limit with `NEAR_CAP_SHARE` or more used: its bar takes the warning tone. */
  readonly nearCap: boolean
  /** What the target asks: "Weekly total: at least 20 mi". */
  readonly rule: string
  /**
   * Where it stands: "11.18 of 20 mi this week"; a running limit names its
   * limit and, with a due date, the bound its pace check uses: "Now 90 km,
   * limit 100 km; pace allows 33.46 km by today", or for a floor "Now 55.0 kg,
   * floor 50.0 kg; pace needs at least 57.4 kg by today".
   */
  readonly reading: string
  /**
   * "Met 5 of the last 6 weeks", for bucketed maintain targets with judged
   * periods; "... logged weeks" when a whole period after the first judged one
   * went unjudged.
   */
  readonly history: string | null
  /**
   * "Log 0 dated between <start> and <end> to count that week" ("... dated
   * <day> to count that day"; "Mark Not done ..." for a done measure) when a
   * period had no entries, went unjudged, and a 0 there would count; for a
   * running total over its due date with nothing logged, "Log 0 dated between
   * <span start> and <due> to count none".
   */
  readonly hint: string | null
  readonly chart: ChartModel
}

/** The entry log shows this many of a measure's newest entries. */
export const MAX_LISTED_ENTRIES = 50

export interface EntryView {
  readonly id: string
  /** Its local day, as the edit form's date field takes it. */
  readonly date: string
  readonly dateLabel: string
  /** As stored (canonical): what an edit that leaves the value alone sends back. */
  readonly value: number
  /** What the edit form's value fields open with: the owner's unit, display precision. */
  readonly typed: number
  /** In the owner's display unit: "11.18 mi", "7 h 30 min", "Done". */
  readonly amount: string
  readonly note: string | null
}

export interface MeasureView {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
  /** The unit a typed value is in (the owner's pref) for mass and distance; else null. */
  readonly inputUnit: EntryUnit | null
  /** Newest first, at most MAX_LISTED_ENTRIES. */
  readonly entries: readonly EntryView[]
  readonly totalEntries: number
}

export interface GoalView {
  readonly id: string
  readonly title: string
  readonly archived: boolean
  readonly kind: OwnerGoal['kind']
  /** A milestone's date; null for an ongoing goal. */
  readonly targetDate: string | null
  /** A milestone's done event, when it has one. */
  readonly doneEvent: OwnerGoal['doneEvent']
  readonly status: TargetStatus
  /** The headline word: "Achieved" for a met milestone, else the status label. */
  readonly statusLabel: string
  /** "Target date: Apr 11, 2027 · 41 days left" for a milestone; null for an ongoing goal. */
  readonly targetDateLine: string | null
  /** The mean of its non-limit targets'; null (no % and no bar) when it has none (#238). */
  readonly progressPercent: number | null
  readonly targets: readonly TargetView[]
  /** The linked habits' (series') titles, by title. */
  readonly habits: readonly string[]
}

type Period = Exclude<TargetWindow, 'entry'>

const PERCENT = 100
/**
 * An "at most" limit this far used (80%: 4 of 5, 80 of 100 km) is near its cap:
 * its bar takes the warning tone (#238). Judged on the share itself, not its
 * rounded percent: 79.5% reads "80% used" but is not near.
 */
const NEAR_CAP_SHARE = 0.8
const ACHIEVEMENT_KINDS: ReadonlySet<string> = new Set(['reach', 'change', 'checkpoint'])
const WINDOW_ADJECTIVE: Readonly<Record<Period, string>> = {
  day: 'Daily',
  week: 'Weekly',
  month: 'Monthly',
}
const PERIOD_NOW: Readonly<Record<Period, string>> = {
  day: 'today',
  week: 'this week',
  month: 'this month',
}
const PERIOD_LAST: Readonly<Record<Period, string>> = {
  day: 'yesterday',
  week: 'last week',
  month: 'last month',
}
const PERIOD_PLURAL: Readonly<Record<Period, string>> = {
  day: 'days',
  week: 'weeks',
  month: 'months',
}
const AGGREGATE_NOUN: Readonly<Record<Aggregation, string>> = {
  latest: 'latest',
  sum: 'total',
  avg: 'average',
  min: 'lowest',
  max: 'highest',
  count: 'count',
}
/** Achievement targets on the entry window read a running value. */
const RUNNING_SCOPE: Readonly<Record<Aggregation, string>> = {
  latest: 'Latest',
  sum: 'Running total',
  avg: 'Average',
  min: 'Lowest',
  max: 'Best',
  count: 'Count',
}

const DATE_FORMAT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
})

/** "Feb 14, 2027" for a local `YYYY-MM-DD` date (read as a calendar day, never shifted). */
export function formatLocalDate(date: string): string {
  return DATE_FORMAT.format(new Date(`${date}T00:00:00Z`))
}

/** A stored value as the user reads it, without the unit word: "11.18", "79.4", "1 h 30 min". */
export function plainAmount(
  dimension: MeasureDimension,
  canonical: number,
  prefs: UnitPrefs,
  freeUnit: string | null,
): string {
  const text = formatMeasureValue(dimension, canonical, prefs, freeUnit)
  if (dimension === 'duration') return text
  const label = unitLabel(dimension, prefs, freeUnit)
  return label === '' ? text : text.slice(0, -(label.length + 1))
}

interface Measured {
  readonly dimension: MeasureDimension
  readonly prefs: UnitPrefs
  readonly freeUnit: string | null
  /** Counts read as whole numbers with no unit, whatever the measure. */
  readonly counting: boolean
}

function amount(m: Measured, canonical: number): string {
  if (m.counting) return String(roundForDisplay('count', canonical))
  return formatMeasureValue(m.dimension, canonical, m.prefs, m.freeUnit)
}

function plain(m: Measured, canonical: number): string {
  if (m.counting) return String(roundForDisplay('count', canonical))
  return plainAmount(m.dimension, canonical, m.prefs, m.freeUnit)
}

function display(m: Measured, canonical: number): number {
  if (m.counting) return canonical
  return roundForDisplay(m.dimension, fromCanonical(m.dimension, canonical, m.prefs))
}

/** The threshold an achievement target aims at (change: baseline plus the delta). */
function aimOf(target: OwnerTarget): number {
  return target.kind === 'change' ? (target.baseline as number) + target.value : target.value
}

function ruleOf(target: OwnerTarget, m: Measured): string {
  const scope =
    target.window !== 'entry'
      ? `${WINDOW_ADJECTIVE[target.window]} ${AGGREGATE_NOUN[target.aggregation]}`
      : ACHIEVEMENT_KINDS.has(target.kind)
        ? RUNNING_SCOPE[target.aggregation]
        : 'Each entry'
  const due = target.dueOn === null ? '' : ` by ${formatLocalDate(target.dueOn)}`
  return `${scope}: ${conditionOf(target, m)}${due}`
}

function conditionOf(target: OwnerTarget, m: Measured): string {
  switch (target.kind) {
    case 'change': {
      const direction = target.value < 0 ? 'down' : 'up'
      return `${direction} ${amount(m, Math.abs(target.value))} from ${amount(m, target.baseline as number)}`
    }
    case 'range':
      return `between ${amount(m, target.value)} and ${amount(m, target.valueHi as number)}`
    case 'below':
      return `at most ${amount(m, target.value)}`
    case 'reach':
    case 'checkpoint':
      return `${target.comparator === 'lte' ? 'at most' : 'at least'} ${amount(m, target.value)}`
    default:
      return `at least ${amount(m, target.value)}`
  }
}

/** How a running limit's reading names its side. */
interface LimitWords {
  /** What the reading calls the threshold. */
  readonly name: string
  /** What the pace line does to the value by today. */
  readonly pace: string
}

const LIMIT_WORDS: Readonly<Record<RunningLimit, LimitWords>> = {
  ceiling: { name: 'limit', pace: 'pace allows' },
  floor: { name: 'floor', pace: 'pace needs at least' },
}

/** A running floor's progress label while it holds: its 100% means "not yet failed". */
const FLOOR_HOLDING = 'Above the floor'

function readingOf(
  target: OwnerTarget,
  result: TargetStatusResult,
  use: CapUse | null,
  m: Measured,
): string {
  // A windowed ceiling reads the very value its bar and status do (#238).
  if (use !== null && target.window !== 'entry') {
    return periodReading(target, target.window, use.used, aimOf(target), m)
  }
  const { current } = result
  if (current === null) return 'No entries yet'
  if (ACHIEVEMENT_KINDS.has(target.kind)) {
    if (result.metOn !== null) {
      return `Met on ${formatLocalDate(result.metOn)} (now ${amount(m, current)})`
    }
    const side = runningLimitOf(target)
    if (side !== null) {
      const words = LIMIT_WORDS[side]
      const limit = `Now ${amount(m, current)}, ${words.name} ${amount(m, aimOf(target))}`
      const { paceBound } = result
      return paceBound === null ? limit : `${limit}; ${words.pace} ${amount(m, paceBound)} by today`
    }
    return `Now ${amount(m, current)}, aiming for ${amount(m, aimOf(target))}`
  }
  if (target.window === 'entry') return `Latest ${amount(m, current)}`
  return periodReading(target, target.window, current, target.value, m)
}

/** A period's value so far: "2 of 3 this week" for a total, "So far 5 km this week" otherwise. */
function periodReading(
  target: OwnerTarget,
  window: Period,
  value: number,
  of: number,
  m: Measured,
): string {
  const now = PERIOD_NOW[window]
  const accumulating = target.aggregation === 'sum' || target.aggregation === 'count'
  if (accumulating && target.kind !== 'range')
    return `${plain(m, value)} of ${amount(m, of)} ${now}`
  return `So far ${amount(m, value)} ${now}`
}

/** A target's bar: its fill, the label beside its status word and its tone. */
interface Bar {
  readonly percent: number
  readonly label: string
  readonly nearCap: boolean
}

/**
 * A limit's progress is no measure of being done (#238): an "at most" limit
 * fills with the share of its cap used (`capUseOf`), and a running floor names
 * its side while it holds, since its progress reads 1 until it fails.
 */
function barOf(target: OwnerTarget, result: TargetStatusResult, use: CapUse | null): Bar {
  if (use !== null) {
    const percent = Math.round(use.share * PERCENT)
    return { percent, label: `${percent}% used`, nearCap: use.share >= NEAR_CAP_SHARE }
  }
  const percent = Math.round(result.progress * PERCENT)
  const holding = result.status === 'on_track' || result.status === 'behind'
  const label = runningLimitOf(target) === 'floor' && holding ? FLOOR_HOLDING : `${percent}% there`
  return { percent, label, nearCap: false }
}

/** When a period went unjudged, it claims nothing about that period: it counts logged ones. */
function historyOf(window: TargetWindow, result: TargetStatusResult): string | null {
  const { history, skipped } = result
  if (history === null || history.judged === 0 || window === 'entry') return null
  if (history.judged === 1) {
    const verdict = history.passed === 1 ? 'Met' : 'Missed'
    return skipped ? `${verdict} the last logged ${window}` : `${verdict} ${PERIOD_LAST[window]}`
  }
  const logged = skipped ? 'logged ' : ''
  return `Met ${history.passed} of the last ${history.judged} ${logged}${PERIOD_PLURAL[window]}`
}

/**
 * An empty period is no data, not a pass (#229): logging a 0 (Not done) on one
 * of its days makes it count. A running total names its whole span.
 */
function hintOf(
  window: TargetWindow,
  dimension: MeasureDimension,
  result: TargetStatusResult,
): string | null {
  const days = result.unlogged
  if (days === null) return null
  const action = dimension === 'done' ? 'Mark Not done' : 'Log 0'
  const dated =
    days.start === days.end
      ? formatLocalDate(days.start)
      : `between ${formatLocalDate(days.start)} and ${formatLocalDate(days.end)}`
  const counts = window === 'entry' ? 'none' : `that ${window}`
  return `${action} dated ${dated} to count ${counts}`
}

function latest(dates: readonly string[]): string {
  return dates.reduce((a, b) => (a > b ? a : b))
}

/**
 * Checkpoints share the chart's y axis: same measure, window and aggregation, so a sum
 * checkpoint is never drawn against a chart of single runs (#279).
 */
function timelineOf(
  target: OwnerTarget,
  goal: OwnerGoal,
  m: Measured,
  points: readonly ChartPoint[],
): ChartTimeline | undefined {
  if (goal.kind !== 'milestone' || goal.targetDate === null || target.window !== 'entry') {
    return undefined
  }
  const checkpoints = goal.targets
    .filter(
      (t) =>
        t.kind === 'checkpoint' &&
        t.measureId === target.measureId &&
        t.window === target.window &&
        t.aggregation === target.aggregation,
    )
    .flatMap((t) =>
      t.dueOn === null
        ? []
        : [
            {
              date: t.dueOn,
              dateLabel: formatLocalDate(t.dueOn),
              label: t.label,
              value: display(m, t.value),
              amount: amount(m, t.value),
            },
          ],
    )
    .sort((a, b) => a.date.localeCompare(b.date))
  const first = points[0]?.start ?? goal.startedOn
  return {
    start: first < goal.startedOn ? first : goal.startedOn,
    end: latest([
      goal.targetDate,
      ...points.map((p) => p.start),
      ...checkpoints.map((c) => c.date),
    ]),
    targetDate: goal.targetDate,
    targetDateLabel: formatLocalDate(goal.targetDate),
    checkpoints,
  }
}

function chartOf(
  target: OwnerTarget,
  goal: OwnerGoal,
  result: TargetStatusResult,
  m: Measured,
  today: string,
): ChartModel {
  const lo = ACHIEVEMENT_KINDS.has(target.kind) ? aimOf(target) : target.value
  const hi = target.kind === 'range' ? display(m, target.valueHi as number) : null
  const unit = m.counting ? '' : unitLabel(m.dimension, m.prefs, m.freeUnit)
  const points = result.periods
    .filter((p): p is StatusPeriod & { readonly value: number } => p.value !== null)
    .map((p) => ({
      start: p.start,
      label: formatLocalDate(p.start),
      value: display(m, p.value),
      passed: p.passed,
      inProgress: p.end >= today,
    }))
  const timeline = timelineOf(target, goal, m, points)
  const entries = target.window === 'entry'
  return {
    shape: entries ? 'points' : 'bars',
    unit,
    line: { lo: display(m, lo), hi },
    points,
    ...(timeline === undefined ? {} : { timeline }),
    ...(entries && ACHIEVEMENT_KINDS.has(target.kind) ? { pointStatus: result.status } : {}),
  }
}

/** A met milestone is "Achieved" (design §2.5); a target that is met stays "Met". */
const ACHIEVED_LABEL = 'Achieved'

export interface GoalHeadline {
  readonly statusLabel: string
  /** Null for a goal of limits only, or no targets: it shows no percent (#238). */
  readonly progressPercent: number | null
}

/** A goal's headline word and whole-percent progress from its roll-up. */
export function goalHeadline(kind: GoalKind, rollUp: GoalRollUp): GoalHeadline {
  return {
    statusLabel:
      kind === 'milestone' && rollUp.status === 'met'
        ? ACHIEVED_LABEL
        : STATUS_LABEL[rollUp.status],
    progressPercent: rollUp.progress === null ? null : Math.round(rollUp.progress * PERCENT),
  }
}

function targetDateLineOf(targetDate: string | null, today: string, met: boolean): string | null {
  if (targetDate === null) return null
  const line = `Target date: ${formatLocalDate(targetDate)}`
  const left = daysBetween(today, targetDate)
  if (met || left < 0) return line
  if (left === 0) return `${line} · today`
  return `${line} · ${left} ${left === 1 ? 'day' : 'days'} left`
}

/** A goal's headline and per-target status, readings and chart series, in the owner's units. */
export function buildGoalView(
  goal: OwnerGoal,
  measures: readonly OwnerMeasure[],
  today: string,
  prefs: UnitPrefs,
): GoalView {
  const targets = goal.targets.map((target) => {
    const measure = measures.find((m) => m.id === target.measureId)
    const dimension = measure?.dimension ?? 'count'
    const judged = { target, dimension, goal, entries: measure?.entries ?? [], today }
    const result = computeTargetStatus(judged)
    const m: Measured = {
      dimension,
      prefs,
      freeUnit: measure?.freeUnit ?? null,
      counting: isCounting(target, dimension),
    }
    const use = capUseOf(judged, result)
    const bar = barOf(target, result, use)
    const view: TargetView = {
      id: target.id,
      label: target.label,
      measureId: target.measureId,
      measureName: measure?.name ?? 'Unknown measure',
      status: limitStatus(judged, result),
      progressPercent: bar.percent,
      progressLabel: bar.label,
      nearCap: bar.nearCap,
      rule: ruleOf(target, m),
      reading: readingOf(target, result, use, m),
      history: historyOf(target.window, result),
      hint: hintOf(target.window, dimension, result),
      chart: chartOf(target, goal, result, m, today),
    }
    return { ...rollUpTarget(judged, result), view }
  })
  const rollUp = rollUpGoal({
    kind: goal.kind,
    targetDate: goal.targetDate,
    today,
    doneEventCompleted: goal.doneEvent?.completed ?? null,
    targets,
  })
  return {
    id: goal.id,
    title: goal.title,
    archived: goal.archivedAt !== null,
    kind: goal.kind,
    targetDate: goal.targetDate,
    doneEvent: goal.doneEvent,
    status: rollUp.status,
    ...goalHeadline(goal.kind, rollUp),
    targetDateLine: targetDateLineOf(goal.targetDate, today, rollUp.status === 'met'),
    targets: targets.map((t) => t.view),
    habits: goal.links.map((link) => link.title),
  }
}

/** The unit a typed value is in: the viewer's pref for mass and distance, else none. */
export function inputUnitOf(dimension: MeasureDimension, prefs: UnitPrefs): EntryUnit | null {
  if (dimension === 'mass') return prefs.massUnit
  if (dimension === 'distance') return prefs.distanceUnit
  return null
}

/** A stored entry value as the edit form shows it: whole minutes, else display precision. */
function typedEntryValue(dimension: MeasureDimension, value: number, prefs: UnitPrefs): number {
  if (dimension === 'duration') return Math.round(value)
  return roundForDisplay(dimension, fromCanonical(dimension, value, prefs))
}

/** The measures a goal's targets read (once each, in target order) with their entry log. */
export function buildMeasureViews(
  goal: OwnerGoal,
  measures: readonly OwnerMeasure[],
  prefs: UnitPrefs,
): MeasureView[] {
  const ids = [...new Set(goal.targets.map((t) => t.measureId))]
  return ids.flatMap((id) => {
    const measure = measures.find((m) => m.id === id)
    if (measure === undefined) return []
    const { dimension, freeUnit } = measure
    const entries = measure.entries
      .slice(-MAX_LISTED_ENTRIES)
      .reverse()
      .map((e) => ({
        id: e.id,
        date: e.localDate,
        dateLabel: formatLocalDate(e.localDate),
        value: e.value,
        typed: typedEntryValue(dimension, e.value, prefs),
        amount: formatMeasureValue(dimension, e.value, prefs, freeUnit),
        note: e.note,
      }))
    return [
      {
        id,
        name: measure.name,
        dimension,
        freeUnit,
        inputUnit: inputUnitOf(dimension, prefs),
        entries,
        totalEntries: measure.entries.length,
      },
    ]
  })
}
