import type { MeasureKey, TargetInput, TemplateKey } from '@/lib/schemas/goals'
import type { MeasureDimension } from '@/lib/units'

// Goal templates as code constants (cybond-specs#39, design §4). A template is
// data: measure specs, target specs and habit suggestions. Values are CANONICAL
// (kg, km, minutes, a plain number); due dates are relative to the goal's
// target date. `composeGoal` (`./compose`) turns any set of them into builder
// drafts. Pure and client-safe: the only imports are types.

export { TEMPLATE_KEYS, type MeasureKey, type TemplateKey } from '@/lib/schemas/goals'

/** A canonical number, or a template parameter (optionally scaled, e.g. -1 for a loss). */
export type TemplateNumber = number | TemplateParamRef

export interface TemplateParamRef {
  readonly param: string
  readonly times?: number
}

/** A due date counted back from the goal's target date. */
export interface RelativeDate {
  readonly weeksBeforeTarget: number
}

export interface MeasureSpec {
  readonly key: MeasureKey
  readonly name: string
  readonly dimension: MeasureDimension
  readonly freeUnit?: string
}

export interface TargetSpec {
  readonly measure: MeasureKey
  /** Shown as written wherever the goal is, so it carries no numbers. */
  readonly label: string
  readonly kind: TargetInput['kind']
  readonly window: TargetInput['window']
  readonly aggregation: TargetInput['aggregation']
  readonly comparator?: 'gte' | 'lte'
  readonly value: TemplateNumber
  readonly valueHi?: TemplateNumber
  readonly dueOn?: RelativeDate
}

export interface HabitSuggestion {
  readonly title: string
  readonly freq: 'daily' | 'weekly'
  /** 0 is Sunday; weekly habits only. */
  readonly weekdays?: readonly number[]
  readonly weeklyTarget: number
  readonly promptMeasure: MeasureKey
  /** A default time of day, so the suggestion is a whole series; the person can move it. */
  readonly startMinutes: number
  readonly durationMin: number
  /** Gear names: offered only to someone who lists them all, and unticked. */
  readonly needs?: readonly string[]
}

export interface TemplateParam {
  readonly key: string
  readonly label: string
  readonly dimension: MeasureDimension
  /** Canonical, as are `min` and `max`. */
  readonly defaultValue: number
  readonly min: number
  readonly max: number
}

export interface GoalTemplate {
  readonly key: TemplateKey
  /** The menu entry. */
  readonly label: string
  /** The goal's starting title: no personal numbers, because a title is shared as written. */
  readonly title: string
  readonly needsTargetDate: boolean
  /** The race itself, offered as a calendar event on the target date. */
  readonly doneEventTitle?: string
  readonly params: readonly TemplateParam[]
  readonly measures: readonly MeasureSpec[]
  readonly targets: readonly TargetSpec[]
  readonly habits: readonly HabitSuggestion[]
}

const MINUTES_PER_HOUR = 60
const MORNING_HOUR = 7
const EVENING_HOUR = 21
/** 07:00, the default time of a suggested habit. */
export const DEFAULT_HABIT_START_MINUTES = MORNING_HOUR * MINUTES_PER_HOUR
/** 21:00, for a habit that belongs to the end of the day. */
export const EVENING_HABIT_START_MINUTES = EVENING_HOUR * MINUTES_PER_HOUR
export const DEFAULT_HABIT_DURATION_MIN = 30

const SUNDAY = 0
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const THURSDAY = 4
const DAYS_PER_WEEK = 7

const HABIT_TIME = {
  startMinutes: DEFAULT_HABIT_START_MINUTES,
  durationMin: DEFAULT_HABIT_DURATION_MIN,
} as const

export const TEMPLATE_MEASURES: Readonly<Record<MeasureKey, MeasureSpec>> = {
  body_weight: { key: 'body_weight', name: 'Body weight', dimension: 'mass' },
  run_distance: { key: 'run_distance', name: 'Run distance', dimension: 'distance' },
  sleep: { key: 'sleep', name: 'Sleep', dimension: 'duration' },
  pages_read: { key: 'pages_read', name: 'Pages read', dimension: 'free', freeUnit: 'pages' },
}

const WEIGH_IN: HabitSuggestion = {
  title: 'Weigh in',
  freq: 'weekly',
  weekdays: [MONDAY],
  weeklyTarget: 1,
  promptMeasure: 'body_weight',
  ...HABIT_TIME,
}
const RUN: HabitSuggestion = {
  title: 'Run',
  freq: 'weekly',
  weekdays: [TUESDAY, THURSDAY, SUNDAY],
  weeklyTarget: 3,
  promptMeasure: 'run_distance',
  ...HABIT_TIME,
}
const LONG_RUN: HabitSuggestion = {
  title: 'Long run',
  freq: 'weekly',
  weekdays: [SUNDAY],
  weeklyTarget: 1,
  promptMeasure: 'run_distance',
  ...HABIT_TIME,
}
// A day neither outdoor run takes (nor the Monday weigh-in).
const TREADMILL_RUN: HabitSuggestion = {
  title: 'Treadmill run',
  freq: 'weekly',
  weekdays: [WEDNESDAY],
  weeklyTarget: 1,
  promptMeasure: 'run_distance',
  needs: ['treadmill'],
  ...HABIT_TIME,
}

const WEEKLY_DISTANCE_TARGET: TargetSpec = {
  measure: 'run_distance',
  label: 'Weekly running distance',
  kind: 'above',
  window: 'week',
  aggregation: 'sum',
  value: { param: 'weekly' },
}

function weeklyDistanceParam(defaultValue: number): TemplateParam {
  return {
    key: 'weekly',
    label: 'Distance per week',
    dimension: 'distance',
    defaultValue,
    min: 1,
    max: 300,
  }
}

const WEEKLY_RUNNING_KM = 20

const LOSE_WEIGHT: GoalTemplate = {
  key: 'lose_weight',
  label: 'Lose weight',
  title: 'Lose weight',
  needsTargetDate: false,
  params: [
    {
      key: 'loss',
      label: 'How much to lose',
      dimension: 'mass',
      defaultValue: 5,
      min: 0.5,
      max: 100,
    },
  ],
  measures: [TEMPLATE_MEASURES.body_weight],
  targets: [
    {
      measure: 'body_weight',
      label: 'Weight lost',
      kind: 'change',
      window: 'entry',
      aggregation: 'latest',
      // The starting weight is typed in the builder, never assumed.
      value: { param: 'loss', times: -1 },
    },
  ],
  habits: [WEIGH_IN],
}

const WEIGHT_RANGE: GoalTemplate = {
  key: 'weight_range',
  label: 'Keep weight in a range',
  title: 'Healthy weight range',
  needsTargetDate: false,
  params: [
    { key: 'lo', label: 'Lowest', dimension: 'mass', defaultValue: 70, min: 20, max: 400 },
    { key: 'hi', label: 'Highest', dimension: 'mass', defaultValue: 74, min: 20, max: 400 },
  ],
  measures: [TEMPLATE_MEASURES.body_weight],
  targets: [
    {
      measure: 'body_weight',
      label: 'Weekly average weight',
      kind: 'range',
      window: 'week',
      aggregation: 'avg',
      value: { param: 'lo' },
      valueHi: { param: 'hi' },
    },
  ],
  habits: [WEIGH_IN],
}

const WEEKLY_RUNNING: GoalTemplate = {
  key: 'weekly_running',
  label: 'Run every week',
  title: 'Run every week',
  needsTargetDate: false,
  params: [weeklyDistanceParam(WEEKLY_RUNNING_KM)],
  measures: [TEMPLATE_MEASURES.run_distance],
  targets: [WEEKLY_DISTANCE_TARGET],
  habits: [RUN, TREADMILL_RUN],
}

interface RaceDefaults {
  readonly key: TemplateKey
  readonly label: string
  readonly weeklyKm: number
  readonly longRunKm: number
  readonly longRunWeeksOut: number
  readonly checkpointKm: number
  readonly checkpointWeeksOut: number
}

function race(defaults: RaceDefaults): GoalTemplate {
  return {
    key: defaults.key,
    label: defaults.label,
    title: defaults.label,
    needsTargetDate: true,
    doneEventTitle: defaults.label,
    params: [
      weeklyDistanceParam(defaults.weeklyKm),
      {
        key: 'longRun',
        label: 'Longest run',
        dimension: 'distance',
        defaultValue: defaults.longRunKm,
        min: 1,
        max: 100,
      },
    ],
    measures: [TEMPLATE_MEASURES.run_distance],
    targets: [
      WEEKLY_DISTANCE_TARGET,
      {
        measure: 'run_distance',
        label: 'Longest run',
        kind: 'reach',
        window: 'entry',
        aggregation: 'max',
        comparator: 'gte',
        value: { param: 'longRun' },
        dueOn: { weeksBeforeTarget: defaults.longRunWeeksOut },
      },
      {
        measure: 'run_distance',
        label: 'Checkpoint run',
        kind: 'checkpoint',
        window: 'entry',
        aggregation: 'max',
        comparator: 'gte',
        value: defaults.checkpointKm,
        dueOn: { weeksBeforeTarget: defaults.checkpointWeeksOut },
      },
    ],
    habits: [RUN, LONG_RUN, TREADMILL_RUN],
  }
}

const MARATHON = race({
  key: 'marathon',
  label: 'Marathon',
  weeklyKm: 30,
  longRunKm: 32,
  longRunWeeksOut: 3,
  checkpointKm: 10,
  checkpointWeeksOut: 10,
})
const HALF_MARATHON = race({
  key: 'half_marathon',
  label: 'Half marathon',
  weeklyKm: 20,
  longRunKm: 18,
  longRunWeeksOut: 2,
  checkpointKm: 10,
  checkpointWeeksOut: 6,
})
const TEN_K = race({
  key: 'ten_k',
  label: '10k',
  weeklyKm: 15,
  longRunKm: 8,
  longRunWeeksOut: 1,
  checkpointKm: 5,
  checkpointWeeksOut: 4,
})

const SLEEP_FLOOR: GoalTemplate = {
  key: 'sleep_floor',
  label: 'Sleep enough',
  title: 'Sleep well',
  needsTargetDate: false,
  params: [
    {
      key: 'min',
      label: 'Hours a night',
      dimension: 'duration',
      defaultValue: 420,
      min: 60,
      max: 720,
    },
  ],
  measures: [TEMPLATE_MEASURES.sleep],
  targets: [
    {
      measure: 'sleep',
      label: 'Sleep each night',
      kind: 'above',
      window: 'entry',
      aggregation: 'latest',
      value: { param: 'min' },
    },
  ],
  habits: [
    {
      title: 'Wind down',
      freq: 'daily',
      weeklyTarget: DAYS_PER_WEEK,
      promptMeasure: 'sleep',
      startMinutes: EVENING_HABIT_START_MINUTES,
      durationMin: DEFAULT_HABIT_DURATION_MIN,
    },
  ],
}

const WEEKLY_READING: GoalTemplate = {
  key: 'weekly_reading',
  label: 'Read every week',
  title: 'Read every week',
  needsTargetDate: false,
  params: [
    {
      key: 'pages',
      label: 'Pages per week',
      dimension: 'free',
      defaultValue: 100,
      min: 1,
      max: 5000,
    },
  ],
  measures: [TEMPLATE_MEASURES.pages_read],
  targets: [
    {
      measure: 'pages_read',
      label: 'Pages read per week',
      kind: 'above',
      window: 'week',
      aggregation: 'sum',
      value: { param: 'pages' },
    },
  ],
  habits: [
    { title: 'Read', freq: 'daily', weeklyTarget: 5, promptMeasure: 'pages_read', ...HABIT_TIME },
  ],
}

export const TEMPLATES_BY_KEY: Readonly<Record<TemplateKey, GoalTemplate>> = {
  lose_weight: LOSE_WEIGHT,
  weight_range: WEIGHT_RANGE,
  weekly_running: WEEKLY_RUNNING,
  marathon: MARATHON,
  half_marathon: HALF_MARATHON,
  ten_k: TEN_K,
  sleep_floor: SLEEP_FLOOR,
  weekly_reading: WEEKLY_READING,
}

/** Every template, in `TEMPLATE_KEYS` order. */
export const GOAL_TEMPLATES: readonly GoalTemplate[] = Object.values(TEMPLATES_BY_KEY)
