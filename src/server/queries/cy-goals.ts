import { STATUS_LABEL, buildGoalView, inputUnitOf, type GoalView } from '@/lib/goals/view'
import type { EntryUnit } from '@/lib/schemas/goals'
import { formatMeasureValue, type MeasureDimension, type UnitPrefs } from '@/lib/units'
import type { ProposalMeasure } from '@/lib/chat/measure-proposal'
import { getGoals, getMeasureList, type OwnerMeasure } from '@/server/queries/goals'

// Cy's one read of goal data (cybond-specs#39 slice 4). A plain module, never
// a server-action file and never client-reachable. It takes no user id: `getGoals`
// and `getMeasureList` bind the session user, so this can only ever read the
// caller's own active goals and measures. Every shape below is built field by field, never a row or view
// spread: no user id, goal or entry id, entry note, linked habit or raw entry
// list reaches the model. Titles, labels and measure names are the person's
// own text; the chat prompt treats tool results as data, not instructions.

/** At most this many goals are reported, in the goal list's own order. */
export const MAX_CY_GOALS = 20

export interface CyTarget {
  readonly label: string
  readonly status: string
  readonly progressPercent: number
  /** What the target asks, in the owner's units: "Weekly total: at least 20 mi". */
  readonly rule: string
  /** Where it stands: "Now 79.4 kg, aiming for 77.0 kg". */
  readonly reading: string
  readonly measureId: string
}

export interface CyGoal {
  readonly title: string
  readonly status: string
  readonly progressPercent: number
  /** A milestone's date (`YYYY-MM-DD`); null for an ongoing goal. */
  readonly targetDate: string | null
  readonly targets: readonly CyTarget[]
}

export interface CyMeasure {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureDimension
  /** The unit a logged value is typed in (mass and distance); null when it takes none. */
  readonly unit: EntryUnit | null
  /** The newest entry, in the owner's units; null when nothing is logged. */
  readonly latest: { readonly date: string; readonly amount: string } | null
}

export interface CyGoals {
  /** The viewer's local date, the status engine's "today". */
  readonly today: string
  readonly goals: readonly CyGoal[]
  readonly measures: readonly CyMeasure[]
}

function toCyGoal(view: GoalView): CyGoal {
  return {
    title: view.title,
    status: view.statusLabel,
    progressPercent: view.progressPercent,
    targetDate: view.targetDate,
    targets: view.targets.map((t) => ({
      label: t.label,
      status: STATUS_LABEL[t.status],
      progressPercent: t.progressPercent,
      rule: t.rule,
      reading: t.reading,
      measureId: t.measureId,
    })),
  }
}

function toCyMeasure(measure: OwnerMeasure, prefs: UnitPrefs): CyMeasure {
  // Entries arrive oldest first.
  const newest = measure.entries.at(-1)
  return {
    id: measure.id,
    name: measure.name,
    dimension: measure.dimension,
    unit: inputUnitOf(measure.dimension, prefs),
    latest:
      newest === undefined
        ? null
        : {
            date: newest.localDate,
            amount: formatMeasureValue(measure.dimension, newest.value, prefs, measure.freeUnit),
          },
  }
}

/** The caller's own active goals for Cy, with the measures they read; null when signed out. */
export async function getCyGoals(): Promise<CyGoals | null> {
  const data = await getGoals()
  if (data === null) return null
  const goals = data.goals
    .slice(0, MAX_CY_GOALS)
    .map((goal) => toCyGoal(buildGoalView(goal, data.measures, data.today, data.prefs)))
  const read = new Set(goals.flatMap((goal) => goal.targets.map((t) => t.measureId)))
  return {
    today: data.today,
    goals,
    measures: data.measures.filter((m) => read.has(m.id)).map((m) => toCyMeasure(m, data.prefs)),
  }
}

/**
 * One of the caller's own measures by id, for `proposeMeasureEntry`; null when
 * the id is not theirs (unknown, another user's, or no session). The id is
 * matched against the session-bound list, never used in a query of its own.
 */
export async function getCyMeasure(measureId: string): Promise<ProposalMeasure | null> {
  const own = (await getMeasureList()).find((measure) => measure.id === measureId)
  if (own === undefined) return null
  return { id: own.id, name: own.name, dimension: own.dimension, freeUnit: own.freeUnit }
}
