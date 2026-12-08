import { and, asc, desc, eq, inArray, isNotNull, isNull, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { goalTargets, goals, measureEntries, measures, users } from '@/db/schema'
import { localDateKey } from '@/lib/check-in-prompt'
import type { StatusEntry, StatusGoal, StatusTarget } from '@/lib/goals/status'
import { MAX_ENTRIES_READ } from '@/lib/schemas/goals'
import { DEFAULT_UNIT_PREFS, type MeasureDimension, type UnitPrefs } from '@/lib/units'
import { getViewerTimeZone } from '@/server/viewer-zone'

// Plain module, not `'use server'`: called from server components only.
// OWNER-ONLY (cybond-specs#39): identity comes from `auth()` and every read
// binds the session user; no function here takes a user id, so no friend,
// profile, search or Cy path can reach another person's goals or entries.
// The shapes feed `computeTargetStatus` / `rollUpGoal` directly.

export interface OwnerTarget extends StatusTarget {
  readonly id: string
  readonly goalId: string
  readonly measureId: string
  readonly position: number
  readonly label: string
}

export interface OwnerGoal extends StatusGoal {
  readonly id: string
  readonly title: string
  readonly archivedAt: Date | null
  /** In display order. */
  readonly targets: readonly OwnerTarget[]
}

export interface OwnerEntry extends StatusEntry {
  readonly id: string
  readonly source: string
  readonly note: string | null
}

export interface OwnerMeasureSummary {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
}

export interface OwnerMeasure extends OwnerMeasureSummary {
  /** Oldest first, at most `MAX_ENTRIES_READ` (the newest). */
  readonly entries: readonly OwnerEntry[]
}

export interface OwnerGoals {
  /** The viewer's local date (the `tz` cookie zone), the engine's "today". */
  readonly today: string
  readonly prefs: UnitPrefs
  readonly goals: readonly OwnerGoal[]
  /** Every measure the goals' targets read. */
  readonly measures: readonly OwnerMeasure[]
}

export interface OwnerGoalDetail {
  readonly today: string
  readonly prefs: UnitPrefs
  readonly goal: OwnerGoal
  readonly measures: readonly OwnerMeasure[]
}

const goalColumns = {
  id: goals.id,
  title: goals.title,
  startedOn: goals.startedOn,
  targetDate: goals.targetDate,
  archivedAt: goals.archivedAt,
}

const measureColumns = {
  id: measures.id,
  name: measures.name,
  dimension: measures.dimension,
  freeUnit: measures.freeUnit,
}

async function sessionUserId(): Promise<string | null> {
  const session = await auth()
  return session?.user?.id ?? null
}

async function viewerToday(): Promise<string> {
  return localDateKey(new Date(), await getViewerTimeZone())
}

async function unitPrefs(userId: string): Promise<UnitPrefs> {
  const [row] = await db
    .select({ massUnit: users.massUnit, distanceUnit: users.distanceUnit })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return row ?? DEFAULT_UNIT_PREFS
}

async function entriesOf(userId: string, measureId: string): Promise<OwnerEntry[]> {
  const rows = await db
    .select({
      id: measureEntries.id,
      value: measureEntries.value,
      localDate: measureEntries.localDate,
      occurredAt: measureEntries.occurredAt,
      createdAt: measureEntries.createdAt,
      source: measureEntries.source,
      note: measureEntries.note,
    })
    .from(measureEntries)
    .where(and(eq(measureEntries.userId, userId), eq(measureEntries.measureId, measureId)))
    .orderBy(
      desc(measureEntries.localDate),
      desc(measureEntries.occurredAt),
      desc(measureEntries.createdAt),
    )
    .limit(MAX_ENTRIES_READ)
  return rows.reverse()
}

interface Loaded {
  readonly goals: OwnerGoal[]
  readonly measures: OwnerMeasure[]
}

/** The caller's goals matching `filter`, with their targets and the measures they read. */
async function loadGoals(userId: string, filter: SQL | undefined): Promise<Loaded> {
  const goalRows = await db
    .select(goalColumns)
    .from(goals)
    .where(and(eq(goals.userId, userId), filter))
    .orderBy(asc(goals.createdAt))
  if (goalRows.length === 0) return { goals: [], measures: [] }

  const targetRows = await db
    .select({
      id: goalTargets.id,
      goalId: goalTargets.goalId,
      measureId: goalTargets.measureId,
      position: goalTargets.position,
      label: goalTargets.label,
      kind: goalTargets.kind,
      window: goalTargets.window,
      aggregation: goalTargets.aggregation,
      comparator: goalTargets.comparator,
      value: goalTargets.value,
      valueHi: goalTargets.valueHi,
      baseline: goalTargets.baseline,
      startsOn: goalTargets.startsOn,
      dueOn: goalTargets.dueOn,
    })
    .from(goalTargets)
    .where(
      and(
        eq(goalTargets.userId, userId),
        inArray(
          goalTargets.goalId,
          goalRows.map((g) => g.id),
        ),
      ),
    )
    .orderBy(asc(goalTargets.position))

  const measureIds = [...new Set(targetRows.map((t) => t.measureId))]
  const measureRows =
    measureIds.length === 0
      ? []
      : await db
          .select(measureColumns)
          .from(measures)
          .where(and(eq(measures.userId, userId), inArray(measures.id, measureIds)))
  const withEntries = await Promise.all(
    measureRows.map(async (m) => ({ ...m, entries: await entriesOf(userId, m.id) })),
  )
  return {
    goals: goalRows.map((g) => ({ ...g, targets: targetRows.filter((t) => t.goalId === g.id) })),
    measures: withEntries,
  }
}

/** The caller's active (unarchived) goals, ready for the status engine; null when signed out. */
export async function getGoals(): Promise<OwnerGoals | null> {
  const userId = await sessionUserId()
  if (userId === null) return null
  const [today, prefs, loaded] = await Promise.all([
    viewerToday(),
    unitPrefs(userId),
    loadGoals(userId, isNull(goals.archivedAt)),
  ])
  return { today, prefs, ...loaded }
}

export interface ArchivedGoal {
  readonly id: string
  readonly title: string
}

/** The caller's archived goals, newest archive first, for links to restore them; null when signed out. */
export async function getArchivedGoals(): Promise<ArchivedGoal[] | null> {
  const userId = await sessionUserId()
  if (userId === null) return null
  return db
    .select({ id: goals.id, title: goals.title })
    .from(goals)
    .where(and(eq(goals.userId, userId), isNotNull(goals.archivedAt)))
    .orderBy(desc(goals.archivedAt))
}

/** One of the caller's goals, archived or not; null when signed out, unknown or someone else's. */
export async function getGoal(goalId: string): Promise<OwnerGoalDetail | null> {
  if (!z.guid().safeParse(goalId).success) return null
  const userId = await sessionUserId()
  if (userId === null) return null
  const [today, prefs, loaded] = await Promise.all([
    viewerToday(),
    unitPrefs(userId),
    loadGoals(userId, eq(goals.id, goalId)),
  ])
  const [goal] = loaded.goals
  if (goal === undefined) return null
  return { today, prefs, goal, measures: loaded.measures }
}

/** The caller's weight and distance units (the goal builder's inputs); defaults when signed out. */
export async function getUnitPrefs(): Promise<UnitPrefs> {
  const userId = await sessionUserId()
  if (userId === null) return DEFAULT_UNIT_PREFS
  return unitPrefs(userId)
}

/** The caller's measures (for the goal builder's "existing measure" picker). */
export async function getMeasureList(): Promise<OwnerMeasureSummary[]> {
  const userId = await sessionUserId()
  if (userId === null) return []
  return db
    .select(measureColumns)
    .from(measures)
    .where(eq(measures.userId, userId))
    .orderBy(asc(measures.name))
}
