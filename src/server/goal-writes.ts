import { and, eq } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { NeonHttpDatabase } from 'drizzle-orm/neon-http'
import type * as schema from '@/db/schema'
import { goalTargets, goals, measures } from '@/db/schema'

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
    db
      .insert(measures)
      .values(plan.measures.map((m) => ({ ...m, userId, createdAt: now, updatedAt: now }))),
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

/** Creates an ongoing goal with its new measures and targets, atomically. */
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
      kind: 'ongoing',
      startedOn,
      createdAt: now,
      updatedAt: now,
    }),
    ...measureInserts(db, plan),
    targetInsert(db, plan),
  ])
}

/**
 * Renames the goal and replaces its whole target list, atomically. A goal
 * that is not the user's matches no row, and its target insert then fails the
 * (goal_id, user_id) FK, so the whole batch rolls back.
 */
export async function replaceGoal(db: GoalWriteDb, plan: GoalWritePlan): Promise<void> {
  const { userId, goalId, title, now } = plan
  await db.batch([
    db
      .update(goals)
      .set({ title, updatedAt: now })
      .where(and(eq(goals.id, goalId), eq(goals.userId, userId))),
    db
      .delete(goalTargets)
      .where(and(eq(goalTargets.goalId, goalId), eq(goalTargets.userId, userId))),
    ...measureInserts(db, plan),
    targetInsert(db, plan),
  ])
}
