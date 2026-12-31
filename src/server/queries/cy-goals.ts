import { STATUS_LABEL, buildGoalView, inputUnitOf, type GoalView } from '@/lib/goals/view'
import type { EntryUnit } from '@/lib/schemas/goals'
import { formatMeasureValue, type MeasureDimension, type UnitPrefs } from '@/lib/units'
import type { ProposalMeasure } from '@/lib/chat/measure-proposal'
import {
  getEntriesLoggedSinceFor,
  getGoalsFor,
  getMeasureListFor,
  getUnitPrefsFor,
  type OwnerMeasure,
} from '@/server/queries/goals'

// Cy's one read of goal data (cybond-specs#39 slice 4). A plain module, never
// a server-action file and never client-reachable. Its user id is the one
// the chat turn's caller authenticated, never a tool's input, and every read is
// bound to it, so this can only ever read the caller's own active goals and measures. Every shape below is built field by field, never a row or view
// spread: no user id, goal or entry id, entry note, linked habit or raw entry
// list reaches the model. Titles, labels and measure names are the person's
// own text; the chat prompt treats tool results as data, not instructions.

/** At most this many goals are reported, in the goal list's own order. */
export const MAX_CY_GOALS = 20

/** At most this many entries are reported per measure, newest first. */
export const MAX_CY_ENTRIES = 3

export interface CyTarget {
  readonly label: string
  readonly status: string
  /** The bar's fill: progress, or for an "at most" limit the share of it used (#238). */
  readonly progressPercent: number
  /** What `progressPercent` means: "60% there", "90% used" or "Above the floor". */
  readonly progressLabel: string
  /** What the target asks, in the owner's units: "Weekly total: at least 20 mi". */
  readonly rule: string
  /** Where it stands: "Now 79.4 kg, aiming for 77.0 kg". */
  readonly reading: string
  readonly measureId: string
}

export interface CyGoal {
  readonly title: string
  readonly status: string
  /** Null for a goal of limits only, or no targets, which shows no percent (#238). */
  readonly progressPercent: number | null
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
  /** Up to `MAX_CY_ENTRIES` entries, newest first, in the owner's units; empty when nothing is logged. */
  readonly recent: readonly { readonly date: string; readonly amount: string }[]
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
      progressLabel: t.progressLabel,
      rule: t.rule,
      reading: t.reading,
      measureId: t.measureId,
    })),
  }
}

function toCyMeasure(measure: OwnerMeasure, prefs: UnitPrefs): CyMeasure {
  // Entries arrive oldest first, already owner-bound by `getGoals`: no extra query.
  const recent = measure.entries
    .slice(-MAX_CY_ENTRIES)
    .reverse()
    .map((entry) => ({
      date: entry.localDate,
      amount: formatMeasureValue(measure.dimension, entry.value, prefs, measure.freeUnit),
    }))
  return {
    id: measure.id,
    name: measure.name,
    dimension: measure.dimension,
    unit: inputUnitOf(measure.dimension, prefs),
    recent,
  }
}

/** The caller's own active goals for Cy, with the measures they read. */
export async function getCyGoals(userId: string, timeZone: string): Promise<CyGoals> {
  const data = await getGoalsFor(userId, timeZone)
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
 * the id is not theirs (unknown or another user's). The id is
 * matched against the caller's own list, never used in a query of its own.
 */
export async function getCyMeasure(
  userId: string,
  measureId: string,
): Promise<ProposalMeasure | null> {
  const own = (await getMeasureListFor(userId)).find((measure) => measure.id === measureId)
  if (own === undefined) return null
  return { id: own.id, name: own.name, dimension: own.dimension, freeUnit: own.freeUnit }
}

/** An entry logged since a Retry's question (`src/server/chat-retry-guard.ts`). */
export interface CyLoggedEntry {
  readonly measureId: string
  readonly measureName: string
  /** In the measure's canonical unit. */
  readonly value: number
  readonly localDate: string
  /** The value in the caller's own units, as Cy reads it. */
  readonly amount: string
}

/** The caller's entries logged at `since` or later. The units are read only when there is one. */
export async function getCyEntriesSince(
  userId: string,
  since: Date,
): Promise<readonly CyLoggedEntry[]> {
  const entries = await getEntriesLoggedSinceFor(userId, since)
  if (entries.length === 0) return []
  const prefs = await getUnitPrefsFor(userId)
  return entries.map(({ measureId, measureName, dimension, freeUnit, value, localDate }) => ({
    measureId,
    measureName,
    value,
    localDate,
    amount: formatMeasureValue(dimension, value, prefs, freeUnit),
  }))
}
