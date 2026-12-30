import {
  checkpointsError,
  DUE_AFTER_START_ERROR,
  editedTargetDateError,
  isAchievementKind,
  MAX_TARGETS_PER_GOAL,
  targetValueError,
  type EditedTarget,
  type GoalChanges,
  type TargetInput,
} from '@/lib/schemas/goals'

// Applies one goal edit to the goal as it is stored now. An edit names only
// what the person changed on the edit page, so a field, or a target, it does
// not name is never written: another page's change to it stays. A field both
// changed is the later save's. What the two make together is checked here, on
// the merged goal; an edit that no longer fits is refused with nothing written.

type Kind = TargetInput['kind']

/** A target as stored: every column a merge reads. */
export interface PlacedTarget {
  readonly id: string
  readonly position: number
  readonly measureId: string
  readonly label: string
  readonly kind: Kind
  readonly window: TargetInput['window']
  readonly aggregation: TargetInput['aggregation']
  readonly comparator: 'gte' | 'lte' | null
  readonly value: number
  readonly valueHi: number | null
  readonly baseline: number | null
  readonly startsOn: string | null
  readonly dueOn: string | null
}

export interface EditedGoal {
  readonly kind: 'ongoing' | 'milestone'
  readonly startedOn: string
  readonly targetDate: string | null
}

export type TargetSet = Partial<Omit<PlacedTarget, 'id' | 'position' | 'measureId' | 'startsOn'>>

export interface AddedTarget extends TargetInput {
  readonly id: string
  /** The place of the target it stands in for, or one after every place the goal uses. */
  readonly position: number
}

export interface GoalEditWrites {
  readonly goal: Pick<GoalChanges, 'title' | 'kind' | 'targetDate'>
  readonly edited: readonly { readonly id: string; readonly set: TargetSet }[]
  readonly added: readonly AddedTarget[]
  readonly removed: readonly string[]
}

interface Refused {
  readonly error: string
}

const RELOAD = 'Reload the page to see the goal as it is now, then make your change again.'
export const NOW_ONGOING_ERROR = `This goal was made ongoing somewhere else, so it has no target date. ${RELOAD}`
export const NONE_LEFT_ERROR = `A goal needs at least one target, and the others were removed somewhere else. ${RELOAD}`
export const TOO_MANY_ERROR = `A goal holds at most ${MAX_TARGETS_PER_GOAL} targets, and some were added somewhere else. ${RELOAD}`

export function targetConflictError(label: string): string {
  return `“${label}” was changed somewhere else in a way that does not fit your change. ${RELOAD}`
}

/** A target moved to another measure gets a new id, so its old one reads as gone too. */
export function targetGoneError(label: string): string {
  return `“${label}” was changed or removed since this page loaded. ${RELOAD}`
}

/** The fields only some kinds hold, and the kinds that cannot do without them. */
const KIND_FIELDS = [
  { field: 'comparator', holds: hasComparator, needs: hasComparator },
  { field: 'valueHi', holds: isRange, needs: isRange },
  { field: 'baseline', holds: isAchievementKind, needs: (kind: Kind) => kind === 'change' },
  { field: 'dueOn', holds: isAchievementKind, needs: (kind: Kind) => kind === 'checkpoint' },
] as const

function hasComparator(kind: Kind): boolean {
  return kind === 'reach' || kind === 'checkpoint'
}

function isRange(kind: Kind): boolean {
  return kind === 'range'
}

/** What a target's number means: an amount, a signed change, or a count of entries. */
function meaning(target: Pick<PlacedTarget, 'kind' | 'aggregation'>): string {
  return `${target.kind === 'change'} ${target.aggregation === 'count'}`
}

/** Without the keys sent as undefined, which would blank a stored field in a spread. */
function defined<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as T
}

interface MergedTarget {
  readonly set: TargetSet
  readonly target: PlacedTarget
}

function mergeTarget(stored: PlacedTarget, edit: EditedTarget): MergedTarget | Refused {
  const { shown } = edit
  const sent = defined({ ...edit, id: undefined, shown: undefined }) as TargetSet
  const conflict = { error: targetConflictError(sent.label ?? shown.label) }
  const kind = sent.kind ?? stored.kind
  // Only its direction was turned: the amount beside it is the page's, not a choice.
  if (shown.amount !== undefined && Math.abs(stored.value) !== shown.amount) return conflict
  let set: TargetSet = { ...sent }
  for (const { field, holds, needs } of KIND_FIELDS) {
    if (!holds(kind)) {
      if (sent[field] != null) return conflict
      if (sent.kind !== undefined) set = { ...set, [field]: null }
    } else if (needs(kind) && { ...stored, ...sent }[field] === null) return conflict
  }
  // A starting value is captured once; an edit never moves a stored one.
  if (set.baseline != null && stored.baseline !== null && set.baseline !== stored.baseline)
    return conflict
  if (!isAchievementKind(kind) && (sent.window ?? stored.window) === 'entry') {
    if ((sent.aggregation ?? 'latest') !== 'latest') return conflict
    if (stored.aggregation !== 'latest') set = { ...set, aggregation: 'latest' }
  }
  const target: PlacedTarget = { ...stored, ...set }
  const typed = meaning({ ...shown, ...sent })
  for (const field of ['value', 'valueHi'] as const) {
    if (target[field] === null) continue
    if ((sent[field] === undefined ? meaning(stored) : typed) !== meaning(target)) return conflict
  }
  if (target.valueHi !== null && target.value >= target.valueHi) return conflict
  // A change has a starting value by now; no other kind's check reads it.
  const error = targetValueError(kind, target.value, target.baseline ?? 0)
  if (error !== null) return { error }
  if (sent.dueOn != null && stored.startsOn !== null && sent.dueOn <= stored.startsOn)
    return { error: DUE_AFTER_START_ERROR }
  return { set, target }
}

function mergedDatesError(
  goal: EditedGoal,
  changes: GoalChanges,
  targets: readonly Pick<PlacedTarget, 'label' | 'kind' | 'dueOn'>[],
  today: string,
): string | null {
  const kind = changes.kind ?? goal.kind
  if (changes.targetDate !== undefined) {
    if (kind === 'ongoing') return NOW_ONGOING_ERROR
    const error = editedTargetDateError(changes.targetDate, goal, today)
    if (error !== null) return error
  }
  const span = { startedOn: goal.startedOn, targetDate: changes.targetDate ?? goal.targetDate }
  for (const { label, kind: targetKind, dueOn } of targets) {
    if (targetKind !== 'checkpoint') continue
    const error =
      kind === 'ongoing'
        ? 'Only a milestone has checkpoints'
        : checkpointsError([{ kind: targetKind, dueOn: dueOn as string }], span)
    if (error !== null) return `${error} (“${label}”). If you cannot see it here, reload the page.`
  }
  return null
}

/** The writes that apply `changes` to the goal as stored, or why they no longer fit it. */
export function mergeGoalEdit(
  goal: EditedGoal,
  stored: readonly PlacedTarget[],
  changes: GoalChanges,
  today: string,
): GoalEditWrites | Refused {
  const byId = new Map(stored.map((target) => [target.id, target]))
  // An added target the goal already holds is this same save, sent again.
  const gone = changes.added.find(
    ({ id, replaces }) => replaces !== undefined && !byId.has(replaces) && !byId.has(id),
  )
  if (gone !== undefined) return { error: targetGoneError(gone.label) }
  let last = Math.max(-1, ...stored.map((target) => target.position))
  const added = changes.added.map(({ replaces, ...target }): AddedTarget => {
    const held = byId.get(target.id) ?? byId.get(replaces ?? '')
    return { ...target, startsOn: today, position: held?.position ?? ++last }
  })
  if (added.some(({ dueOn }) => dueOn !== undefined && dueOn <= today))
    return { error: DUE_AFTER_START_ERROR }

  const replaced = changes.added.flatMap(({ replaces }) =>
    replaces === undefined ? [] : [replaces],
  )
  const removed = [...changes.removed, ...replaced]
  for (const id of removed) byId.delete(id)
  const edited: GoalEditWrites['edited'][number][] = []
  for (const edit of changes.edited) {
    const target = byId.get(edit.id)
    if (target === undefined) return { error: targetGoneError(edit.shown.label) }
    const merged = mergeTarget(target, edit)
    if ('error' in merged) return merged
    byId.set(edit.id, merged.target)
    edited.push({ id: edit.id, set: merged.set })
  }

  for (const { id } of added) byId.delete(id)
  const targets = [
    ...byId.values(),
    ...added.map(({ label, kind, dueOn }) => ({ label, kind, dueOn: dueOn ?? null })),
  ]
  if (targets.length === 0) return { error: NONE_LEFT_ERROR }
  if (targets.length > MAX_TARGETS_PER_GOAL) return { error: TOO_MANY_ERROR }
  const error = mergedDatesError(goal, changes, targets, today)
  if (error !== null) return { error }
  const { title, kind, targetDate } = changes
  return { goal: defined({ title, kind, targetDate }), edited, added, removed }
}
