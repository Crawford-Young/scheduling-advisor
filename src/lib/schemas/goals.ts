import { z } from 'zod'
import { daysBetween } from '@/lib/iso-date'
import {
  DEFAULT_UNIT_PREFS,
  isDistanceUnit,
  isMassUnit,
  toCanonical,
  type MeasureDimension,
} from '@/lib/units'

// Goal inputs (cybond-specs#39, design §1 caps). Every schema is strict, so an
// extra key such as `userId` rejects the whole input. Target values are
// CANONICAL (kg, km, minutes...; the form converts with `toCanonical`); an
// entry names its display unit and the server converts it, because Cy's
// proposal (slice 4) carries the unit the person spoke in. A milestone goal
// carries a `targetDate` and may hold checkpoint targets (slice 3); bounds that
// need the server's "today" live in the action (`targetStartError`,
// `targetDateError`), not in Zod.

export const MAX_ACTIVE_GOALS = 30
export const MAX_TARGETS_PER_GOAL = 12
export const MAX_MEASURES = 60
export const MAX_LINKS_PER_GOAL = 10
/** Exclusive, canonical; the `measure_entries_value_range` CHECK matches it. */
export const MAX_MEASURE_VALUE = 1e6
export const MAX_BACKFILL_DAYS = 365
export const MAX_ENTRY_NOTE = 200
export const MAX_ENTRIES_READ = 5000
export const MAX_GOAL_TITLE = 80
export const MAX_MEASURE_NAME = 60
export const MAX_FREE_UNIT = 16
export const MAX_TARGET_LABEL = 60
/** Provenance only; every template adds at least one target. */
export const MAX_TEMPLATE_KEYS = MAX_TARGETS_PER_GOAL

// Mirrors of the schema's enum tuples, kept here so a client form can import
// this module without pulling in drizzle (a unit test pins them equal).
export const GOAL_MEASURE_DIMENSIONS = [
  'mass',
  'distance',
  'duration',
  'count',
  'free',
  'done',
] as const
/** The kinds any goal takes: every target kind except `checkpoint`. */
export const SLICE_1_TARGET_KINDS = ['reach', 'change', 'above', 'below', 'range'] as const
/** Every target kind; `checkpoint` is for milestone goals only. */
export const GOAL_TARGET_KINDS = [...SLICE_1_TARGET_KINDS, 'checkpoint'] as const
export const GOAL_KINDS = ['ongoing', 'milestone'] as const
export type GoalKind = (typeof GOAL_KINDS)[number]
/** A template measure's stable ref (design §4.1): one row per user and key. */
export const MEASURE_KEYS = ['body_weight', 'run_distance', 'sleep', 'pages_read'] as const
export type MeasureKey = (typeof MEASURE_KEYS)[number]
/**
 * The goal templates' keys (design §4.3), in menu order. The bare tuple lives
 * here so this module never imports `@/lib/goals/templates`, which imports it.
 */
export const TEMPLATE_KEYS = [
  'lose_weight',
  'weight_range',
  'weekly_running',
  'marathon',
  'half_marathon',
  'ten_k',
  'sleep_floor',
  'weekly_reading',
] as const
export type TemplateKey = (typeof TEMPLATE_KEYS)[number]
export const GOAL_TARGET_WINDOWS = ['entry', 'day', 'week', 'month'] as const
export const GOAL_AGGREGATIONS = ['latest', 'sum', 'avg', 'min', 'max', 'count'] as const
export const ENTRY_UNITS = ['kg', 'lb', 'km', 'mi'] as const
export type EntryUnit = (typeof ENTRY_UNITS)[number]

export const FUTURE_ENTRY_ERROR = 'You can only log today or an earlier day'
export const BACKFILL_ERROR = `You can only log the last ${MAX_BACKFILL_DAYS} days`
export const START_BACKFILL_ERROR = `A target can start at most ${MAX_BACKFILL_DAYS} days before today`
/** The answer to a save whose own write failed: it alone may have been stored all the same. */
export const GOAL_SAVE_FAILED = 'Failed to save goal'
export const TARGET_DATE_ERROR = 'The target date must be after the goal starts'
export const DUE_AFTER_START_ERROR = 'The due date must be after the start date'
export const CHECKPOINT_EARLY_ERROR = 'A checkpoint cannot be before the goal starts'
export const CHECKPOINT_LATE_ERROR = 'A checkpoint cannot be after the target date'

const ACHIEVEMENT_KINDS: ReadonlySet<string> = new Set(['reach', 'change', 'checkpoint'])
const COMPARATOR_KINDS: ReadonlySet<string> = new Set(['reach', 'checkpoint'])
const MAINTAIN_KINDS: ReadonlySet<string> = new Set(['above', 'below', 'range'])

const localDate = z.iso.date()
const measureValue = z.number().min(0).lt(MAX_MEASURE_VALUE)
const text = (max: number): z.ZodString => z.string().trim().min(1).max(max)

const newMeasureSchema = z
  .strictObject({
    id: z.guid(),
    name: text(MAX_MEASURE_NAME),
    dimension: z.enum(GOAL_MEASURE_DIMENSIONS),
    freeUnit: text(MAX_FREE_UNIT).optional(),
    // From a template: the server reuses the caller's measure with this key.
    key: z.enum(MEASURE_KEYS).optional(),
  })
  .refine((m) => (m.dimension === 'free') === (m.freeUnit !== undefined), {
    message: 'A free measure needs a unit label, and only a free measure has one',
    path: ['freeUnit'],
  })
export type NewMeasureInput = z.infer<typeof newMeasureSchema>

type Issues = z.core.$RefinementCtx

/** What an edit may change of a stored target: its measure and its start stay. */
const editableFields = {
  label: text(MAX_TARGET_LABEL),
  kind: z.enum(GOAL_TARGET_KINDS),
  window: z.enum(GOAL_TARGET_WINDOWS),
  aggregation: z.enum(GOAL_AGGREGATIONS),
  comparator: z.enum(['gte', 'lte']).optional(),
  // A signed delta for `change`; checked per kind below.
  value: z.number().gt(-MAX_MEASURE_VALUE).lt(MAX_MEASURE_VALUE),
  valueHi: measureValue.optional(),
  baseline: measureValue.optional(),
  dueOn: localDate.optional(),
}

const targetFields = {
  measureId: z.guid(),
  ...editableFields,
  // At most MAX_BACKFILL_DAYS back: `targetStartError`, checked against the server's today.
  startsOn: localDate.optional(),
}

const targetSchema = z.strictObject(targetFields).superRefine(refineTarget)
export type TargetInput = z.infer<typeof targetSchema>

function refineTarget(t: TargetInput, ctx: Issues): void {
  const issue = (path: string, message: string): void => {
    ctx.addIssue({ code: 'custom', path: [path], message })
  }
  if (COMPARATOR_KINDS.has(t.kind) !== (t.comparator !== undefined)) {
    issue('comparator', 'A reach or checkpoint target needs a comparator, and only they have one')
  }
  if ((t.kind === 'range') !== (t.valueHi !== undefined)) {
    issue('valueHi', 'A range target needs a high value, and only a range target has one')
  } else if (t.valueHi !== undefined && t.value >= t.valueHi) {
    issue('valueHi', 'The high value must be above the low value')
  }
  refineValue(t, ctx)
  if (t.baseline !== undefined && !ACHIEVEMENT_KINDS.has(t.kind)) {
    issue('baseline', 'Only a reach, change or checkpoint target has a baseline')
  }
  if (t.dueOn !== undefined && !ACHIEVEMENT_KINDS.has(t.kind)) {
    issue('dueOn', 'Only a reach, change or checkpoint target has a due date')
  }
  if (t.kind === 'checkpoint' && t.dueOn === undefined) {
    issue('dueOn', 'A checkpoint needs a due date')
  }
  if (t.startsOn !== undefined && t.dueOn !== undefined && t.startsOn >= t.dueOn) {
    issue('dueOn', DUE_AFTER_START_ERROR)
  }
  if (t.window === 'entry' && MAINTAIN_KINDS.has(t.kind) && t.aggregation !== 'latest') {
    issue('aggregation', 'A per-entry target judges each entry, so it reads the latest')
  }
}

/** The kinds that can carry a baseline and a due date: `reach`, `change`, `checkpoint`. */
export function isAchievementKind(kind: TargetInput['kind']): boolean {
  return ACHIEVEMENT_KINDS.has(kind)
}

const CHANGE_END_ERROR = 'The target value is out of range'

/** A change target ends at `baseline + value`, which must itself be a storable value. */
export function changeEndError(value: number, baseline: number): string | null {
  const end = baseline + value
  return end < 0 || end >= MAX_MEASURE_VALUE ? CHANGE_END_ERROR : null
}

/** What is wrong with a target's value for its kind, or null. `baseline` is a change's own. */
export function targetValueError(
  kind: TargetInput['kind'],
  value: number,
  baseline: number,
): string | null {
  if (kind !== 'change') return value < 0 ? 'The value cannot be negative' : null
  return value === 0 ? 'A change target needs a non-zero change' : changeEndError(value, baseline)
}

function refineValue(t: Pick<TargetInput, 'kind' | 'value' | 'baseline'>, ctx: Issues): void {
  const issue = (path: string, message: string): void => {
    ctx.addIssue({ code: 'custom', path: [path], message })
  }
  if (t.kind === 'change' && t.baseline === undefined) {
    issue('baseline', 'A change target needs a starting value')
    return
  }
  const error = targetValueError(t.kind, t.value, t.baseline ?? 0)
  if (error !== null) issue('value', error)
}

const templateKeys = z
  .array(z.enum(TEMPLATE_KEYS))
  .max(MAX_TEMPLATE_KEYS)
  .refine((keys) => new Set(keys).size === keys.length, { message: 'Each template is named once' })

const goalFields = {
  title: text(MAX_GOAL_TITLE),
  kind: z.enum(GOAL_KINDS).default('ongoing'),
  /** A milestone's date; after today on create, after `startedOn` on edit (the action). */
  targetDate: localDate.optional(),
  measures: z.array(newMeasureSchema).max(MAX_TARGETS_PER_GOAL).default([]),
  targets: z.array(targetSchema).min(1).max(MAX_TARGETS_PER_GOAL),
}

interface GoalShape {
  readonly kind: GoalKind
  readonly targetDate?: string
  readonly measures: readonly NewMeasureInput[]
  readonly targets: readonly TargetInput[]
}

const distinct = (values: readonly unknown[]): boolean => new Set(values).size === values.length

function refineNewMeasures(
  measures: GoalShape['measures'],
  targets: readonly { readonly measureId: string }[],
  ctx: Issues,
): void {
  const ids = measures.map((m) => m.id)
  const names = measures.map((m) => m.name.toLowerCase())
  const keys = measures.flatMap((m) => (m.key === undefined ? [] : [m.key]))
  if (!distinct(ids) || !distinct(names) || !distinct(keys)) {
    ctx.addIssue({ code: 'custom', path: ['measures'], message: 'Each new measure must differ' })
  }
  const used = new Set(targets.map((t) => t.measureId))
  if (ids.some((id) => !used.has(id))) {
    ctx.addIssue({ code: 'custom', path: ['measures'], message: 'A new measure has no target' })
  }
}

function refineGoal(goal: GoalShape, ctx: Issues): void {
  if ((goal.kind === 'milestone') !== (goal.targetDate !== undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: ['targetDate'],
      message: 'A milestone needs a target date, and only a milestone has one',
    })
  }
  if (goal.kind !== 'milestone' && goal.targets.some((t) => t.kind === 'checkpoint')) {
    ctx.addIssue({ code: 'custom', path: ['targets'], message: 'Only a milestone has checkpoints' })
  }
  refineNewMeasures(goal.measures, goal.targets, ctx)
}

export const createGoalSchema = z
  .strictObject({ ...goalFields, templateKeys: templateKeys.default([]) })
  .superRefine(refineGoal)
export type CreateGoalInput = z.infer<typeof createGoalSchema>
/** What a client sends: the defaulted keys (`kind`, `measures`, `templateKeys`) are optional. */
export type CreateGoalRequest = z.input<typeof createGoalSchema>

/**
 * The fields of one stored target the person changed. `shown` is how the page
 * showed it: it names the target in a refusal, and says what a sent number means.
 * `amount` is there when only a change's direction was turned: the size it showed.
 */
const editedTargetSchema = z.strictObject({
  id: z.guid(),
  shown: z.strictObject({
    label: text(MAX_TARGET_LABEL),
    kind: targetFields.kind,
    aggregation: targetFields.aggregation,
    amount: measureValue.optional(),
  }),
  ...z.strictObject(editableFields).partial().shape,
  dueOn: localDate.nullable().optional(),
})
export type EditedTarget = z.infer<typeof editedTargetSchema>

/**
 * A new target; the server starts it today. Its id is the page's, so a save sent
 * twice adds it once. `replaces` names the stored target whose measure changed.
 */
const addedTargetSchema = z
  .strictObject({
    id: z.guid(),
    replaces: z.guid().optional(),
    measureId: targetFields.measureId,
    ...editableFields,
  })
  .superRefine(refineTarget)

const targetList = <T extends z.ZodType>(item: T): z.ZodDefault<z.ZodArray<T>> =>
  z.array(item).max(MAX_TARGETS_PER_GOAL).default([])

/** What one edit changed, and nothing else: a key not sent was not touched. */
export const goalChangesSchema = z
  .strictObject({
    id: z.guid(),
    title: goalFields.title.optional(),
    kind: z.enum(GOAL_KINDS).optional(),
    targetDate: localDate.optional(),
    measures: goalFields.measures,
    edited: targetList(editedTargetSchema),
    added: targetList(addedTargetSchema),
    removed: targetList(z.guid()),
  })
  .superRefine((goal, ctx) => {
    if (
      goal.kind !== undefined &&
      (goal.kind === 'milestone') !== (goal.targetDate !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['targetDate'],
        message: 'A milestone needs a target date, and only a milestone has one',
      })
    }
    refineNewMeasures(goal.measures, goal.added, ctx)
    const named = [
      ...goal.edited.map((t) => t.id),
      ...goal.added.flatMap((t) => (t.replaces === undefined ? [t.id] : [t.id, t.replaces])),
      ...goal.removed,
    ]
    if (!distinct(named)) {
      ctx.addIssue({ code: 'custom', path: ['edited'], message: 'Each target is named once' })
    }
  })
export type GoalChanges = z.infer<typeof goalChangesSchema>
/** What the edit page sends: an empty list may be left out. */
export type GoalChangesRequest = z.input<typeof goalChangesSchema>

/** Sets (or, with null, clears) a milestone's done event: the race itself. */
export const setGoalDoneEventSchema = z.strictObject({
  goalId: z.guid(),
  eventId: z.guid().nullable(),
})

export const goalIdSchema = z.strictObject({ id: z.guid() })
export const archiveGoalSchema = z.strictObject({ id: z.guid(), archived: z.boolean() })

/** What friends see of a goal (slice 5): nothing, or its progress. `values` is unused in v1. */
export const GOAL_SHARE_CHOICES = ['private', 'progress'] as const
export type GoalShareChoice = (typeof GOAL_SHARE_CHOICES)[number]
export const setGoalShareLevelSchema = z.strictObject({
  id: z.guid(),
  shareLevel: z.enum(GOAL_SHARE_CHOICES),
})
export const deleteMeasureEntrySchema = z.strictObject({ id: z.guid() })
export const deleteMeasureSchema = z.strictObject({ id: z.guid() })

/** Links a series (a habit) to a goal; `promptMeasureId` is what its check-in asks for. */
export const linkSeriesSchema = z.strictObject({
  goalId: z.guid(),
  seriesId: z.guid(),
  promptMeasureId: z.guid().optional(),
})
export const unlinkSeriesSchema = z.strictObject({ goalId: z.guid(), seriesId: z.guid() })

/** One value per distinct prompt measure; a series is linked to at most one per active goal. */
export const MAX_CHECK_IN_MEASURES = MAX_ACTIVE_GOALS

/**
 * The values a check-in logs for its series' prompt measures. The server
 * stamps the day, time, source and check-in, so the client names only the
 * measure, the value and (mass, distance) the unit it was typed in.
 */
export const logCheckInMeasuresSchema = z.strictObject({
  eventId: z.guid(),
  entries: z
    .array(
      z.strictObject({
        measureId: z.guid(),
        value: measureValue,
        unit: z.enum(ENTRY_UNITS).optional(),
      }),
    )
    .min(1)
    .max(MAX_CHECK_IN_MEASURES)
    .refine((entries) => new Set(entries.map((e) => e.measureId)).size === entries.length, {
      message: 'Each measure takes one value',
    }),
})
export type LogCheckInMeasuresInput = z.infer<typeof logCheckInMeasuresSchema>
export type CheckInMeasureEntryInput = LogCheckInMeasuresInput['entries'][number]

const entryFields = {
  // In `unit` when one is named; range-checked again once canonical.
  value: measureValue,
  unit: z.enum(ENTRY_UNITS).optional(),
  date: localDate,
  note: z
    .string()
    .trim()
    .max(MAX_ENTRY_NOTE)
    .optional()
    .transform((note) => (note ? note : undefined)),
}

export const logMeasureEntrySchema = z.strictObject({
  measureId: z.guid(),
  ...entryFields,
  // `check_in` is written by the check-in path only (slice 2).
  // Client-settable provenance label; affects only the caller's own rows; never
  // used for authorization, billing or branching (#230).
  source: z.enum(['manual', 'cy']).default('manual'),
})
export type LogMeasureEntryInput = z.infer<typeof logMeasureEntrySchema>

/**
 * What an edit changes in an entry: a field it does not name keeps what is
 * stored, and a null (or blank) note takes the note off. A whole entry, as an
 * older page sends, is refused.
 */
export const measureEntryChangesSchema = z.strictObject({
  id: z.guid(),
  value: z.strictObject({ amount: measureValue, unit: z.enum(ENTRY_UNITS).optional() }).optional(),
  date: localDate.optional(),
  note: z
    .string()
    .trim()
    .max(MAX_ENTRY_NOTE)
    .nullable()
    .transform((note) => note || null)
    .optional(),
})
export type MeasureEntryChanges = z.infer<typeof measureEntryChangesSchema>
/** What a write of an entry that failed answers: it may be stored. */
export const ENTRY_SAVE_FAILED = 'Failed to save entry'
/** What an edit or delete of an entry that is no longer there answers. */
export const ENTRY_GONE = 'Entry not found'
/** What a delete of an entry that failed answers: it may be gone. */
export const ENTRY_DELETE_FAILED = 'Failed to delete entry'

/** Null when `date` is in [today - MAX_BACKFILL_DAYS, today], else the refusal. */
export function entryDateError(date: string, today: string): string | null {
  const back = daysBetween(date, today)
  if (back < 0) return FUTURE_ENTRY_ERROR
  if (back > MAX_BACKFILL_DAYS) return BACKFILL_ERROR
  return null
}

/**
 * Null when no target starts more than MAX_BACKFILL_DAYS before `today` (the
 * server's date in the viewer zone, so the bound lives in the action, not Zod).
 */
export function targetStartError(
  targets: readonly { readonly startsOn?: string }[],
  today: string,
): string | null {
  const tooOld = targets.some(
    (t) => t.startsOn !== undefined && daysBetween(t.startsOn, today) > MAX_BACKFILL_DAYS,
  )
  return tooOld ? START_BACKFILL_ERROR : null
}

/** The goal a checkpoint is dated within; `targetDate` is absent while none is set. */
export interface CheckpointSpan {
  readonly startedOn: string
  readonly targetDate?: string | null | undefined
}

/**
 * What is wrong with a checkpoint's date, or null: it falls within its goal,
 * from the day the goal started to its target date, both included. Today plays
 * no part, since an old goal has checkpoints behind it. Shared by the builder
 * (a field error) and both goal actions, which know the goal's start.
 */
export function checkpointDateError(dueOn: string, goal: CheckpointSpan): string | null {
  if (dueOn < goal.startedOn) return CHECKPOINT_EARLY_ERROR
  if (goal.targetDate != null && dueOn > goal.targetDate) return CHECKPOINT_LATE_ERROR
  return null
}

/** The first checkpoint target dated outside its goal, as `checkpointDateError` words it. */
export function checkpointsError(
  targets: readonly { readonly kind: string; readonly dueOn?: string | undefined }[],
  goal: CheckpointSpan,
): string | null {
  const errors = targets.flatMap((t) =>
    t.kind === 'checkpoint' && t.dueOn !== undefined ? [checkpointDateError(t.dueOn, goal)] : [],
  )
  return errors.find((error) => error !== null) ?? null
}

/**
 * Null when a milestone's `targetDate` is after `from`: today when the goal is
 * created (and, with `editedTargetDateError`, when its date is changed).
 */
export function targetDateError(targetDate: string | undefined, from: string): string | null {
  return targetDate !== undefined && targetDate <= from ? TARGET_DATE_ERROR : null
}

/**
 * The date rule on an edit. "After today" is a creation rule, so the date a
 * goal already has is saved as it is, even once it has passed. A changed one
 * must be after today, and after the goal's own start when that is later (the
 * `goals_target_after_start` CHECK; the viewer may have moved zones since).
 */
export function editedTargetDateError(
  targetDate: string | undefined,
  stored: { readonly startedOn: string; readonly targetDate: string | null },
  today: string,
): string | null {
  if (targetDate === (stored.targetDate ?? undefined)) return null
  return targetDateError(targetDate, today > stored.startedOn ? today : stored.startedOn)
}

interface CanonicalValueOk {
  readonly value: number
}
interface CanonicalValueError {
  readonly error: string
}
export type CanonicalValue = CanonicalValueOk | CanonicalValueError

/**
 * An entry's stored value: converted from `unit`, which mass and distance
 * require and every other dimension forbids. Counts are whole, done is 0 or 1.
 */
export function canonicalEntryValue(
  dimension: MeasureDimension,
  value: number,
  unit: EntryUnit | undefined,
): CanonicalValue {
  if (dimension === 'mass' || dimension === 'distance') {
    const fits = unit !== undefined && (dimension === 'mass' ? isMassUnit : isDistanceUnit)(unit)
    if (!fits) return { error: `Name a ${dimension} unit` }
    const prefs =
      dimension === 'mass'
        ? { ...DEFAULT_UNIT_PREFS, massUnit: unit as 'kg' | 'lb' }
        : { ...DEFAULT_UNIT_PREFS, distanceUnit: unit as 'km' | 'mi' }
    const canonical = toCanonical(dimension, value, prefs)
    return canonical < MAX_MEASURE_VALUE ? { value: canonical } : { error: 'Value out of range' }
  }
  if (unit !== undefined) return { error: 'This measure takes no unit' }
  if (dimension === 'count' && !Number.isInteger(value)) return { error: 'Enter a whole number' }
  if (dimension === 'done' && value !== 0 && value !== 1) return { error: 'Enter done or not done' }
  return { value }
}
