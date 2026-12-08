import { newTargetDraft, type ExistingMeasure, type GoalTargetDraft } from '@/lib/goals/builder'
import type { ComposedGoal } from '@/lib/goals/compose'
import { TEMPLATE_MEASURES, TEMPLATES_BY_KEY } from '@/lib/goals/templates'
import {
  MAX_TARGETS_PER_GOAL,
  type MeasureKey,
  type NewMeasureInput,
  type TemplateKey,
} from '@/lib/schemas/goals'

// How the goal builder's form state follows its templates (cybond-specs#39
// slice 3). Pure and client-safe. `composeGoal` proposes drafts; these helpers
// fold a new proposal into what the person has already typed, so picking
// another template or moving the target date never throws their edits away.

const TEMPLATE_KEY_SEPARATOR = '.'
const MS_PER_DAY = 86_400_000
const ISO_DATE_LENGTH = 10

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

/**
 * The id a template measure will have once the goal is saved. The server
 * reuses the person's own measure of that name and dimension, so that one wins
 * over the id this save sends; undefined when the goal no longer reads it.
 */
export function savedMeasureId(
  key: MeasureKey,
  sent: readonly NewMeasureInput[] | undefined,
  existing: readonly ExistingMeasure[],
): string | undefined {
  const spec = TEMPLATE_MEASURES[key]
  const own = existing.find(
    (m) => m.name.toLowerCase() === spec.name.toLowerCase() && m.dimension === spec.dimension,
  )
  return own?.id ?? sent?.find((m) => m.key === key)?.id
}

/** The day after a `YYYY-MM-DD` date: the earliest target date a goal can have. */
export function dayAfter(date: string): string {
  const ms = Date.parse(`${date}T00:00:00Z`) + MS_PER_DAY
  return new Date(ms).toISOString().slice(0, ISO_DATE_LENGTH)
}
