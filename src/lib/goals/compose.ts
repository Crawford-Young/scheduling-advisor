import { unmetNeeds } from '@/lib/gear'
import { newTargetDraft, templateMeasureOption, type GoalTargetDraft } from '@/lib/goals/builder'
import {
  TEMPLATES_BY_KEY,
  TEMPLATE_MEASURES,
  type GoalTemplate,
  type HabitSuggestion,
  type RelativeDate,
  type TargetSpec,
  type TemplateNumber,
} from '@/lib/goals/templates'
import { DAYS_PER_WEEK, addDays } from '@/lib/iso-date'
import type { GoalKind, MeasureKey, TemplateKey } from '@/lib/schemas/goals'
import type { CreateSeries } from '@/lib/schemas/series'
import { fromCanonical, roundForDisplay, type MeasureDimension, type UnitPrefs } from '@/lib/units'

// Composition of goal templates into builder drafts (cybond-specs#39, design
// §4.2). Pure and zone-free: the caller passes its local `today`. The result is
// form state, so it goes through `buildGoalInput` and the strict schema like a
// hand-built goal, and the person can edit every field first.

/** Canonical parameter values by template, then by that template's param key. */
export type TemplateParamValues = Readonly<
  Partial<Record<TemplateKey, Readonly<Record<string, number>>>>
>

export interface ComposeOptions {
  /** The viewer's local date, `YYYY-MM-DD`. */
  readonly today: string
  readonly prefs: UnitPrefs
  /** The milestone's date; needed when any template `needsTargetDate`. */
  readonly targetDate?: string
  /** Starting values as typed, in the person's units, by measure. */
  readonly baselines?: Readonly<Partial<Record<MeasureKey, string>>>
  /** Overrides of the templates' parameter defaults. */
  readonly params?: TemplateParamValues
  /** The person's gear keys; left out means no gear. */
  readonly gear?: readonly string[]
}

/** Something the person still has to enter before the goal can be saved. */
export interface RequiredField {
  readonly field: 'targetDate' | 'baseline'
  /** The draft a baseline belongs to; null for the goal's own target date. */
  readonly draftKey: string | null
  readonly label: string
}

/** A template target left out because its due date had already passed. */
export interface DroppedTarget {
  readonly templateKey: TemplateKey
  readonly label: string
  readonly dueOn: string
  readonly reason: string
}

export interface ComposedGoal {
  readonly title: string
  readonly kind: GoalKind
  /** '' for an ongoing goal, and for a milestone whose date is still required. */
  readonly targetDate: string
  readonly templateKeys: readonly TemplateKey[]
  readonly drafts: readonly GoalTargetDraft[]
  readonly habits: readonly HabitSuggestion[]
  /** The first milestone template's event title, for "add it to your calendar". */
  readonly doneEventTitle: string | null
  readonly required: readonly RequiredField[]
  readonly dropped: readonly DroppedTarget[]
}

const TARGET_DATE_LABEL = 'Target date'

/** A canonical number as the string the form would hold, in the person's units. */
export function typedAmount(
  dimension: MeasureDimension,
  canonical: number,
  prefs: UnitPrefs,
): string {
  return String(roundForDisplay(dimension, fromCanonical(dimension, canonical, prefs)))
}

interface Part {
  readonly template: GoalTemplate
  readonly params: Readonly<Record<string, number>>
}

function resolve(value: TemplateNumber, part: Part): number {
  if (typeof value === 'number') return value
  // Every ref names a declared param (pinned in templates.test.ts).
  return (part.params[value.param] as number) * (value.times ?? 1)
}

interface Outcome {
  readonly draft?: GoalTargetDraft
  readonly required?: RequiredField
  readonly dropped?: DroppedTarget
}

function dueDate(due: RelativeDate | undefined, targetDate: string): string {
  return due === undefined || targetDate === ''
    ? ''
    : addDays(targetDate, -due.weeksBeforeTarget * DAYS_PER_WEEK)
}

function composeTarget(
  spec: TargetSpec,
  index: number,
  part: Part,
  targetDate: string,
  options: ComposeOptions,
): Outcome {
  const templateKey = part.template.key
  const dueOn = dueDate(spec.dueOn, targetDate)
  if (dueOn !== '' && dueOn <= options.today) {
    const reason = `Its due date, ${dueOn}, is not after today.`
    return { dropped: { templateKey, label: spec.label, dueOn, reason } }
  }
  const { dimension } = TEMPLATE_MEASURES[spec.measure]
  const value = resolve(spec.value, part)
  const key = `${templateKey}.${index}`
  const baseline = spec.kind === 'change' ? (options.baselines?.[spec.measure] ?? '').trim() : ''
  const draft: GoalTargetDraft = {
    ...newTargetDraft(key, templateMeasureOption(spec.measure)),
    label: spec.label,
    kind: spec.kind,
    window: spec.window,
    aggregation: spec.aggregation,
    comparator: spec.comparator ?? 'gte',
    direction: value < 0 ? 'down' : 'up',
    value: typedAmount(dimension, Math.abs(value), options.prefs),
    valueHi:
      spec.valueHi === undefined
        ? ''
        : typedAmount(dimension, resolve(spec.valueHi, part), options.prefs),
    baseline,
    dueOn,
  }
  if (spec.kind === 'change' && baseline === '') {
    return { draft, required: { field: 'baseline', draftKey: key, label: spec.label } }
  }
  return { draft }
}

function present<T>(items: readonly (T | undefined)[]): T[] {
  return items.filter((item): item is T => item !== undefined)
}

function uniqueHabits(habits: readonly HabitSuggestion[]): HabitSuggestion[] {
  const seen = new Set<string>()
  return habits.filter((habit) => !seen.has(habit.title) && seen.add(habit.title))
}

/**
 * Any set of templates as one goal's drafts: targets in order, measures shared
 * by key (`template:<key>`), habits by title (less any whose gear the person
 * does not list), the first template's title, and a milestone when any part
 * needs a target date. Nothing is invented: a missing target date or baseline
 * is listed in `required`, and a target that would already be due is listed in
 * `dropped`.
 */
export function composeGoal(
  templateKeys: readonly TemplateKey[],
  options: ComposeOptions,
): ComposedGoal {
  const keys = [...new Set(templateKeys)]
  const parts = keys.map((key): Part => {
    const template = TEMPLATES_BY_KEY[key]
    const defaults = Object.fromEntries(template.params.map((p) => [p.key, p.defaultValue]))
    return { template, params: { ...defaults, ...options.params?.[key] } }
  })
  const milestone = parts.find((part) => part.template.needsTargetDate)
  const targetDate = milestone === undefined ? '' : (options.targetDate ?? '')
  const outcomes = parts.flatMap((part) =>
    part.template.targets.map((spec, i) => composeTarget(spec, i, part, targetDate, options)),
  )
  const dateNeeded: RequiredField[] =
    milestone !== undefined && targetDate === ''
      ? [{ field: 'targetDate', draftKey: null, label: TARGET_DATE_LABEL }]
      : []
  return {
    title: parts[0]?.template.title ?? '',
    kind: milestone === undefined ? 'ongoing' : 'milestone',
    targetDate,
    templateKeys: keys,
    drafts: present(outcomes.map((o) => o.draft)),
    habits: uniqueHabits(parts.flatMap((part) => part.template.habits)).filter(
      (habit) => unmetNeeds(habit.needs, options.gear ?? []).length === 0,
    ),
    doneEventTitle: milestone?.template.doneEventTitle ?? null,
    required: [...dateNeeded, ...present(outcomes.map((o) => o.required))],
    dropped: present(outcomes.map((o) => o.dropped)),
  }
}

/** Whether a habit is offered only to someone with the right gear; `[]` needs none. */
export function needsGear(habit: HabitSuggestion): boolean {
  return (habit.needs?.length ?? 0) > 0
}

export type HabitSeriesInput = Pick<
  CreateSeries,
  'title' | 'freq' | 'weekdays' | 'startMinutes' | 'durationMin' | 'tracked' | 'weeklyTarget'
>

/** A suggested habit as `createSeries` input: tracked, at its default time of day. */
export function habitSeriesInput(habit: HabitSuggestion): HabitSeriesInput {
  const [first, ...rest] = habit.weekdays ?? []
  return {
    title: habit.title,
    freq: habit.freq,
    ...(first === undefined ? {} : { weekdays: [first, ...rest] }),
    startMinutes: habit.startMinutes,
    durationMin: habit.durationMin,
    tracked: true,
    weeklyTarget: habit.weeklyTarget,
  }
}
