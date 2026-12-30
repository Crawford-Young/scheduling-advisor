import {
  buildGoalInput,
  isCounting,
  newTargetDraft,
  takesDueDate,
  type DraftErrors,
  type ExistingMeasure,
  type GoalDraftFields,
  type GoalDraftKind,
  type GoalTargetDraft,
} from '@/lib/goals/builder'
import { typedAmount, type ComposedGoal } from '@/lib/goals/compose'
import { TEMPLATES_BY_KEY } from '@/lib/goals/templates'
import { formatLocalDate } from '@/lib/goals/view'
import { addDays, daysBetween } from '@/lib/iso-date'
import {
  MAX_TARGETS_PER_GOAL,
  editedTargetDateError,
  isAchievementKind,
  type GoalKind,
  type TargetInput,
  type TemplateKey,
  type GoalChangesRequest,
} from '@/lib/schemas/goals'
import { changedValues } from '@/lib/field-changes'
import { boxText } from '@/lib/typed-number'
import type { UnitPrefs } from '@/lib/units'

// How the goal builder's form state follows its templates (cybond-specs#39
// slice 3). Pure and client-safe. `composeGoal` proposes drafts; these helpers
// fold a new proposal into what the person has already typed, so picking
// another template or moving the target date never throws their edits away.

const TEMPLATE_KEY_SEPARATOR = '.'

/** A draft `composeGoal` made (`<templateKey>.<index>`), as against a hand-built one. */
export function isTemplateDraft(key: string): boolean {
  return key.includes(TEMPLATE_KEY_SEPARATOR)
}

function isUntouched(draft: GoalTargetDraft): boolean {
  const blank: GoalTargetDraft = newTargetDraft(draft.key)
  return (Object.keys(blank) as (keyof GoalTargetDraft)[]).every((f) => draft[f] === blank[f])
}

export interface MergeOptions {
  /** Template drafts the person removed: they stay out until the template is unpicked. */
  readonly removed: ReadonlySet<string>
  /** The target date moved, so relative due dates follow it. */
  readonly redate: boolean
  /** The key for the blank draft an otherwise empty form gets. */
  readonly blankKey: string
}

/**
 * The form's drafts after a new composition: the templates' targets first, in
 * order, each keeping what the person typed into it, then the hand-built ones
 * (an untouched blank one is dropped). A form never has zero targets.
 */
export function mergeDrafts(
  current: readonly GoalTargetDraft[],
  composed: ComposedGoal,
  options: MergeOptions,
): GoalTargetDraft[] {
  const fromTemplates = composed.drafts
    .filter((draft) => !options.removed.has(draft.key))
    .map((draft) => {
      const typed = current.find((c) => c.key === draft.key)
      if (typed === undefined) return draft
      return options.redate && draft.dueOn !== '' ? { ...typed, dueOn: draft.dueOn } : typed
    })
  const byHand = current.filter((c) => !isTemplateDraft(c.key) && !isUntouched(c))
  const merged = [...fromTemplates, ...byHand]
  return merged.length > 0 ? merged : [newTargetDraft(options.blankKey)]
}

/** What the person still has to type, by name, given the form as it stands. */
export function stillNeeded(
  composed: ComposedGoal,
  targetDate: string,
  drafts: readonly GoalTargetDraft[],
): string[] {
  return composed.required.flatMap((need) => {
    if (need.field === 'targetDate') return targetDate === '' ? [need.label] : []
    const draft = drafts.find((d) => d.key === need.draftKey)
    const open = draft !== undefined && draft.kind === 'change' && draft.baseline.trim() === ''
    return open ? [`Starting value for ${need.label}`] : []
  })
}

/** Whether adding this template would pass the per-goal target cap. */
export function overflowsTargets(key: TemplateKey, draftCount: number): boolean {
  return draftCount + TEMPLATES_BY_KEY[key].targets.length > MAX_TARGETS_PER_GOAL
}

/** The day after a `YYYY-MM-DD` date: the earliest target date a goal can have. */
export function dayAfter(date: string): string {
  return addDays(date, 1)
}

// The edit form (`/goals/[goalId]/edit`): the stored goal back to the drafts
// the builder holds, and those drafts to `saveGoalChanges` input. A draft made from
// a stored target carries that target's id as its key.

/** A stored target as the owner-bound query reads it: canonical values. */
export interface StoredTarget {
  readonly id: string
  readonly measureId: string
  readonly label: string
  readonly kind: GoalDraftKind
  readonly window: TargetInput['window']
  readonly aggregation: TargetInput['aggregation']
  readonly comparator: 'gte' | 'lte' | null
  readonly value: number
  readonly valueHi: number | null
  readonly baseline: number | null
  readonly startsOn: string | null
  readonly dueOn: string | null
}

export interface StoredGoal {
  readonly id: string
  readonly title: string
  readonly kind: GoalKind
  readonly startedOn: string
  readonly targetDate: string | null
  readonly targets: readonly StoredTarget[]
  /** A milestone's linked done event, by title: the edit form says a date move leaves it. */
  readonly doneEventTitle?: string | null
}

type AmountField = 'value' | 'valueHi' | 'baseline'

function targetToDraft(
  target: StoredTarget,
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
): GoalTargetDraft {
  const measure = existing.find((m) => m.id === target.measureId)
  const shape = { ...newTargetDraft(target.id), aggregation: target.aggregation }
  // A count is a whole number in no unit, as is a measure this form cannot name.
  const convert = measure !== undefined && !isCounting(shape, measure.dimension)
  const amount = (canonical: number | null): string => {
    if (canonical === null) return ''
    const size = Math.abs(canonical)
    return convert ? typedAmount(measure.dimension, size, prefs) : boxText(size)
  }
  return {
    ...newTargetDraft(target.id, target.measureId),
    // The builder names an unnamed target after its measure, so that name is no name.
    label: target.label === measure?.name ? '' : target.label,
    kind: target.kind,
    window: target.window,
    aggregation: target.aggregation,
    comparator: target.comparator ?? 'gte',
    direction: target.kind === 'change' && target.value > 0 ? 'up' : 'down',
    value: amount(target.value),
    valueHi: amount(target.valueHi),
    baseline: amount(target.baseline),
    dueOn: target.dueOn ?? '',
  }
}

/** A stored goal's targets as the builder's drafts, numbers typed in the owner's units. */
export function goalToDrafts(
  goal: Pick<StoredGoal, 'targets'>,
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
): GoalTargetDraft[] {
  return goal.targets.map((target) => targetToDraft(target, existing, prefs))
}

/** The stored target a draft still edits: same id, same measure (else a delete and an add). */
function editedTarget(
  goal: Pick<StoredGoal, 'targets'>,
  draft: GoalTargetDraft,
): StoredTarget | null {
  return goal.targets.find((t) => t.id === draft.key && t.measureId === draft.measure) ?? null
}

/**
 * Whether a draft's starting value is the stored one, which an edit never
 * re-captures: the form shows it read-only.
 */
export function keepsBaseline(goal: Pick<StoredGoal, 'targets'>, draft: GoalTargetDraft): boolean {
  const own = editedTarget(goal, draft)
  return own !== null && own.baseline !== null
}

type EditedTargetRequest = NonNullable<GoalChangesRequest['edited']>[number]

/**
 * A built target that edits a stored one. A number whose field still holds what
 * the form showed is taken as stored, at full precision, so saving a goal whose numbers
 * the display rounds (80 kg read as 176.4 lb) never moves them.
 */
function keepStored(
  target: TargetInput,
  draft: GoalTargetDraft,
  own: StoredTarget,
  shown: GoalTargetDraft,
): TargetInput {
  const countsAlike = (target.aggregation === 'count') === (own.aggregation === 'count')
  const kept = (field: AmountField): number | undefined => {
    const sent = target[field]
    const was = own[field]
    if (sent === undefined || was === null) return sent
    if (!countsAlike || Number(draft[field]) !== Number(shown[field])) return sent
    return sent < 0 ? -Math.abs(was) : Math.abs(was)
  }
  const valueHi = kept('valueHi')
  const baseline = kept('baseline')
  return {
    ...target,
    value: kept('value') as number,
    ...(valueHi === undefined ? {} : { valueHi }),
    ...(baseline === undefined ? {} : { baseline }),
  }
}

/** What a target's number means: a signed change, a count of entries, or an amount. */
function meaning(target: Pick<StoredTarget, 'kind' | 'aggregation'>): string {
  return `${target.kind === 'change'} ${target.aggregation === 'count'}`
}

/** A built target as it is stored, under `id`; an edit never moves a stored starting value. */
function asStored(id: string, target: TargetInput, own: StoredTarget | null): StoredTarget {
  const baseline = own?.baseline ?? target.baseline ?? null
  return {
    ...target,
    id,
    comparator: target.comparator ?? null,
    valueHi: target.valueHi ?? null,
    baseline: isAchievementKind(target.kind) ? baseline : null,
    startsOn: own?.startsOn ?? null,
    dueOn: target.dueOn ?? null,
  }
}

/**
 * What to send of a stored target: each field that `now` changes, or null when it
 * changes none.
 */
function targetChanges(own: StoredTarget, now: StoredTarget): EditedTargetRequest | null {
  const { id } = now
  const names = new Set<string>(Object.keys(changedValues(own, now)))
  if (names.size === 0) return null
  const reread = meaning(own) !== meaning(now)
  // The same number read another way is a new number.
  if (reread) names.add('value').add('valueHi')
  // An empty field is one its kind has no use for, but for a due date taken away.
  const sent = Object.entries(now).filter(
    ([field, value]) =>
      names.has(field) && (value !== null || (field === 'dueOn' && takesDueDate(now.kind))),
  )
  const amount = Math.abs(now.value)
  const turned = names.has('value') && !reread && Math.abs(own.value) === amount
  const shown = {
    label: own.label,
    kind: own.kind,
    aggregation: own.aggregation,
    ...(turned ? { amount } : {}),
  }
  return { id, shown, ...Object.fromEntries(sent) }
}

export const STARTS_TODAY_DUE_ERROR =
  'This target starts today, so its due date must be after today'

/** A kept target's due date on or before its stored start, which the form never shows. */
function keptStartDueError(start: string): string {
  return `This target counts from ${formatLocalDate(start)}, so its due date must be after that day`
}

/**
 * The day an edited draft's target counts from, as `saveGoalChanges` writes it: a
 * target the goal does not hold yet (added here, or moved to another measure)
 * starts today, and a kept one keeps its stored start, which may be none.
 */
function startOf(
  goal: Pick<StoredGoal, 'targets'>,
  draft: GoalTargetDraft,
  today: string,
): string | null {
  const own = editedTarget(goal, draft)
  return own === null ? today : own.startsOn
}

/** The first day the edit form offers as a draft's due date: after its start, never before today. */
export function earliestDue(
  goal: Pick<StoredGoal, 'targets'>,
  draft: GoalTargetDraft,
  today: string,
): string {
  const start = startOf(goal, draft, today)
  return start !== null && start >= today ? dayAfter(start) : today
}

/**
 * What is wrong with a draft's due date against the day its target starts, or
 * null: the server refuses a due date on or before that day, so the form says
 * so on the field first.
 */
function dueStartError(
  goal: Pick<StoredGoal, 'targets'>,
  draft: GoalTargetDraft,
  today: string,
): string | null {
  if (!takesDueDate(draft.kind) || draft.dueOn === '') return null
  const start = startOf(goal, draft, today)
  if (start === null || draft.dueOn > start) return null
  return editedTarget(goal, draft) === null ? STARTS_TODAY_DUE_ERROR : keptStartDueError(start)
}

/** What an edit sets beside the title and targets, and the viewer's local day it is saved on. */
export interface GoalEditFields extends Pick<GoalDraftFields, 'kind' | 'targetDate'> {
  readonly today: string
}

interface UpdateBuilt {
  readonly input: GoalChangesRequest
}
interface UpdateInvalid {
  readonly errors: DraftErrors
}
export type UpdateResult = UpdateBuilt | UpdateInvalid

/**
 * What the edit form changed of the goal it opened with, as `saveGoalChanges`
 * input, or the field errors that stop it. The whole form is judged, and only
 * what differs from the goal it opened with is sent.
 */
export function buildGoalUpdate(
  goal: StoredGoal,
  title: string,
  drafts: readonly GoalTargetDraft[],
  existing: readonly ExistingMeasure[],
  prefs: UnitPrefs,
  newId: () => string,
  { today, ...fields }: GoalEditFields,
): UpdateResult {
  const dated = { ...fields, startedOn: goal.startedOn }
  const built = buildGoalInput(title, drafts, existing, prefs, newId, dated)
  const dueErrors: DraftErrors = Object.fromEntries(
    drafts.flatMap((draft) => {
      const error = dueStartError(goal, draft, today)
      return error === null ? [] : [[`${draft.key}.dueOn`, error]]
    }),
  )
  // On a shared field the form's own message (a checkpoint outside its goal) is the one shown.
  if ('errors' in built) return { errors: { ...dueErrors, ...built.errors } }
  if (Object.keys(dueErrors).length > 0) return { errors: dueErrors }
  const { measures, targets, title: builtTitle, kind = 'ongoing', targetDate = null } = built.input
  const edited: EditedTargetRequest[] = []
  const added: NonNullable<GoalChangesRequest['added']> = []
  const replaced = new Set<string>()
  const now = targets.map((target, index): StoredTarget => {
    const draft = drafts[index] as GoalTargetDraft
    const own = editedTarget(goal, draft)
    if (own === null) {
      const id = newId()
      const moved = goal.targets.some((t) => t.id === draft.key)
      if (moved) replaced.add(draft.key)
      added.push({ id, ...(moved ? { replaces: draft.key } : {}), ...target })
      return asStored(id, target, null)
    }
    const kept = keepStored(target, draft, own, targetToDraft(own, existing, prefs))
    const stored = asStored(own.id, kept, own)
    const changes = targetChanges(own, stored)
    if (changes !== null) edited.push(changes)
    return stored
  })
  const staying = new Set([...now.map(({ id }) => id), ...replaced])
  const removed = goal.targets.map(({ id }) => id).filter((id) => !staying.has(id))
  const changed = changedValues<object>(goal, { title: builtTitle, kind, targetDate })
  const kindSent = 'kind' in changed
  const fieldChanges = {
    ...('title' in changed ? { title: builtTitle } : {}),
    ...(kindSent ? { kind } : {}),
    // A kind goes with its date, and an ongoing goal has none.
    ...(targetDate !== null && (kindSent || 'targetDate' in changed) ? { targetDate } : {}),
  }
  return { input: { id: goal.id, ...fieldChanges, measures, edited, added, removed } }
}

/** How many days a milestone's date moved (negative when earlier); 0 with no date on a side. */
export function daysMoved(from: string | null, to: string): number {
  if (from === null || to === '') return 0
  return daysBetween(from, to)
}

/**
 * The stored due date of a checkpoint this edit left where it was stored, or
 * null: one just added, re-dated or moved to another measure is not such a
 * checkpoint, and neither is any other kind of target, stored or as edited
 * (a dated reach made a checkpoint here was never one, #279).
 */
function untouchedCheckpointDue(
  goal: Pick<StoredGoal, 'targets'>,
  draft: GoalTargetDraft,
): string | null {
  if (draft.kind !== 'checkpoint') return null
  const own = editedTarget(goal, draft)
  if (own?.kind !== 'checkpoint') return null
  return own.dueOn === draft.dueOn ? own.dueOn : null
}

/** Whether moving the target date has any checkpoint to take with it (`shiftCheckpoints`). */
export function hasCheckpointToMove(
  goal: Pick<StoredGoal, 'targets'>,
  drafts: readonly GoalTargetDraft[],
): boolean {
  return drafts.some((draft) => untouchedCheckpointDue(goal, draft) !== null)
}

/**
 * The drafts with each stored checkpoint moved by `days`: the days the target
 * date moved. Applied only when the person asks for it, and only to a
 * checkpoint this edit left where it was stored: one just added, re-dated or
 * moved to another measure stays where the person put it. Where a moved one
 * lands is judged like any other date (`checkpointDateError`).
 */
export function shiftCheckpoints(
  goal: Pick<StoredGoal, 'targets'>,
  drafts: readonly GoalTargetDraft[],
  days: number,
): readonly GoalTargetDraft[] {
  return drafts.map((d) => {
    const storedDue = untouchedCheckpointDue(goal, d)
    return storedDue === null ? d : { ...d, dueOn: addDays(storedDue, days) }
  })
}

/**
 * The form's errors with each refused due date a shift moved naming where it
 * moved to: the Due field still shows the date the person sees, not the
 * shifted one that was judged (#279). `shown` and `sent` are the drafts before
 * and after `shiftCheckpoints`, in the same order.
 */
export function explainShiftedDue(
  errors: DraftErrors,
  shown: readonly GoalTargetDraft[],
  sent: readonly GoalTargetDraft[],
): DraftErrors {
  const explained = { ...errors }
  sent.forEach((draft, index) => {
    const field = `${draft.key}.dueOn`
    const error = errors[field]
    if (error === undefined || draft.dueOn === shown[index]?.dueOn) return
    explained[field] =
      `${error}: moved with the target date, it would be due ${formatLocalDate(draft.dueOn)}. ` +
      'Change its due date, or untick the move.'
  })
  return explained
}

/**
 * What is wrong with an edited milestone's date as typed, or null. The date
 * the goal already has stays valid once it has passed; a changed one must be
 * after today (`editedTargetDateError`, which the server applies as well).
 */
export function editDateError(
  goal: Pick<StoredGoal, 'startedOn' | 'targetDate'>,
  targetDate: string,
  today: string,
): string | null {
  return targetDate === '' ? null : editedTargetDateError(targetDate, goal, today)
}
