import { and, eq, inArray, or, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { NeonHttpDatabase } from 'drizzle-orm/neon-http'
import type * as schema from '@/db/schema'
import { goalTargets, goals, measures } from '@/db/schema'
import type { GoalKind, MeasureKey } from '@/lib/schemas/goals'

// A plain module (never 'use server'): the multi-row goal writes. It takes
// `db` as a parameter and imports neither `@/db` nor env, so the e2e suite
// runs these exact batches against real Postgres (tests/e2e/signed-in/
// goals-batch.spec.ts). neon-http has no interactive transactions; drizzle's
// `db.batch` sends every statement in ONE Neon HTTP transaction request, all
// or nothing. Callers own validation and ownership checks: the composite FKs
// (goal_id|measure_id, user_id) still refuse a cross-user row in the database.

export type GoalWriteDb = NeonHttpDatabase<typeof schema>

type TargetInsert = typeof goalTargets.$inferInsert
type MeasureInsert = typeof measures.$inferInsert

export interface GoalMeasureRow {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureInsert['dimension']
  readonly freeUnit: string | null
  /** A template measure's ref; one row per user and key (`resolveKeyedMeasures`). */
  readonly key?: MeasureKey | null
}

export interface GoalTargetRow {
  readonly measureId: string
  readonly label: string
  readonly kind: TargetInsert['kind']
  readonly window: TargetInsert['window']
  readonly aggregation: TargetInsert['aggregation']
  readonly comparator: 'gte' | 'lte' | null
  readonly value: number
  readonly valueHi: number | null
  readonly baseline: number | null
  readonly startsOn: string | null
  readonly dueOn: string | null
}

export interface GoalWritePlan {
  readonly userId: string
  readonly goalId: string
  readonly title: string
  /** Defaults to `ongoing`. */
  readonly kind?: GoalKind
  /** A milestone's date; null (the default) for an ongoing goal. */
  readonly targetDate?: string | null
  /** Provenance. A new goal defaults to none; a replace keeps the stored ones unless sent. */
  readonly templateKeys?: readonly string[]
  /** Measures created with this write (client uuids). */
  readonly measures: readonly GoalMeasureRow[]
  /** The goal's whole target list, in display order. */
  readonly targets: readonly GoalTargetRow[]
  readonly now: Date
}

type Query = BatchItem<'pg'>

function measureInserts(db: GoalWriteDb, plan: GoalWritePlan): Query[] {
  if (plan.measures.length === 0) return []
  const { userId, now } = plan
  return [
    db.insert(measures).values(
      plan.measures.map((m) => ({
        ...m,
        key: m.key ?? null,
        userId,
        createdAt: now,
        updatedAt: now,
      })),
    ),
  ]
}

function targetInsert(db: GoalWriteDb, plan: GoalWritePlan): Query {
  const { userId, goalId, now } = plan
  return db.insert(goalTargets).values(
    plan.targets.map((t, position) => ({
      ...t,
      userId,
      goalId,
      position,
      createdAt: now,
      updatedAt: now,
    })),
  )
}

export interface GoalRows {
  readonly measures: readonly GoalMeasureRow[]
  readonly targets: readonly GoalTargetRow[]
}

/**
 * Find-or-create for template measures (design §4.2): a new measure carrying a
 * `key` is dropped from the insert list when the user already has that key, or
 * else a measure of the same name and dimension, and the targets naming it are
 * pointed at the existing row. Unkeyed measures are left alone. The read binds
 * `userId`, so only the caller's own measures are ever reused.
 */
export async function resolveKeyedMeasures(
  db: GoalWriteDb,
  userId: string,
  rows: GoalRows,
): Promise<GoalRows> {
  const keyed = rows.measures.flatMap((m) => (m.key ? [{ ...m, key: m.key }] : []))
  if (keyed.length === 0) return rows
  const owned = await db
    .select({
      id: measures.id,
      key: measures.key,
      name: measures.name,
      dimension: measures.dimension,
    })
    .from(measures)
    .where(
      and(
        eq(measures.userId, userId),
        or(
          inArray(
            measures.key,
            keyed.map((m) => m.key),
          ),
          inArray(
            sql`lower(${measures.name})`,
            keyed.map((m) => m.name.toLowerCase()),
          ),
        ),
      ),
    )
  const existing = new Map<string, string>()
  for (const m of keyed) {
    const found =
      owned.find((o) => o.key === m.key) ??
      owned.find(
        (o) => o.name.toLowerCase() === m.name.toLowerCase() && o.dimension === m.dimension,
      )
    if (found) existing.set(m.id, found.id)
  }
  return {
    measures: rows.measures.filter((m) => !existing.has(m.id)),
    targets: rows.targets.map((t) => ({
      ...t,
      measureId: existing.get(t.measureId) ?? t.measureId,
    })),
  }
}

/** Creates a goal (ongoing or milestone) with its new measures and targets, atomically. */
export async function writeNewGoal(
  db: GoalWriteDb,
  plan: GoalWritePlan & { readonly startedOn: string },
): Promise<void> {
  const { userId, goalId, title, startedOn, now } = plan
  await db.batch([
    db.insert(goals).values({
      id: goalId,
      userId,
      title,
      kind: plan.kind ?? 'ongoing',
      startedOn,
      targetDate: plan.targetDate ?? null,
      templateKeys: [...(plan.templateKeys ?? [])],
      createdAt: now,
      updatedAt: now,
    }),
    ...measureInserts(db, plan),
    targetInsert(db, plan),
  ])
}

/**
 * Renames the goal, sets its kind and target date and replaces its whole
 * target list, atomically. An ongoing goal has no done event, so turning a
 * milestone into one clears it. A goal
 * that is not the user's matches no row, and its target insert then fails the
 * (goal_id, user_id) FK, so the whole batch rolls back.
 */
export async function replaceGoal(db: GoalWriteDb, plan: GoalWritePlan): Promise<void> {
  const { userId, goalId, title, now } = plan
  const kind = plan.kind ?? 'ongoing'
  await db.batch([
    db
      .update(goals)
      .set({
        title,
        kind,
        targetDate: plan.targetDate ?? null,
        ...(kind === 'ongoing' ? { doneEventId: null } : {}),
        ...(plan.templateKeys ? { templateKeys: [...plan.templateKeys] } : {}),
        updatedAt: now,
      })
      .where(and(eq(goals.id, goalId), eq(goals.userId, userId))),
    db
      .delete(goalTargets)
      .where(and(eq(goalTargets.goalId, goalId), eq(goalTargets.userId, userId))),
    ...measureInserts(db, plan),
    targetInsert(db, plan),
  ])
}
