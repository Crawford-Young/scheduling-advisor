import { and, eq, inArray, isNull, notExists, notInArray, or, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { NeonHttpDatabase } from 'drizzle-orm/neon-http'
import type * as schema from '@/db/schema'
import { goalSeriesLinks, goalTargets, goals, measureEntries, measures } from '@/db/schema'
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
  /**
   * A replace only: the goal's stored target this row edits in place, keeping
   * its id and `created_at`. The caller has read it back as the owner's.
   */
  readonly id?: string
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

interface PlacedTarget {
  readonly target: GoalTargetRow
  /** Its index in the goal's whole target list. */
  readonly position: number
}

function placed(plan: GoalWritePlan, kept: boolean): PlacedTarget[] {
  return plan.targets
    .map((target, position) => ({ target, position }))
    .filter(({ target }) => (target.id !== undefined) === kept)
}

/** The new targets (those naming no stored row), each at its place in the list. */
function targetInserts(db: GoalWriteDb, plan: GoalWritePlan): Query[] {
  const { userId, goalId, now } = plan
  const fresh = placed(plan, false)
  if (fresh.length === 0) return []
  return [
    db.insert(goalTargets).values(
      fresh.map(({ target, position }) => ({
        ...target,
        userId,
        goalId,
        position,
        createdAt: now,
        updatedAt: now,
      })),
    ),
  ]
}

/** Past every position a goal's targets can end at (smallint; the cap is 12). */
const POSITION_PARK = 1000

function ownTargets(plan: GoalWritePlan): ReturnType<typeof and> {
  return and(eq(goalTargets.goalId, plan.goalId), eq(goalTargets.userId, plan.userId))
}

/**
 * Drops every stored target the plan does not keep, then edits the kept ones
 * in place. They are first parked past every final position, so no order of
 * updates can trip the (goal_id, position) unique constraint. Each statement
 * binds the goal AND the user; a kept id that is no longer there matches no row.
 */
function keptTargetWrites(db: GoalWriteDb, plan: GoalWritePlan): Query[] {
  const kept = placed(plan, true)
  const own = ownTargets(plan)
  if (kept.length === 0) return [db.delete(goalTargets).where(own)]
  const ids = kept.map(({ target }) => target.id as string)
  return [
    db.delete(goalTargets).where(and(own, notInArray(goalTargets.id, ids))),
    db
      .update(goalTargets)
      .set({ position: sql`${goalTargets.position} + ${POSITION_PARK}` })
      .where(own),
    ...kept.map(({ target: { id, ...fields }, position }) =>
      db
        .update(goalTargets)
        .set({ ...fields, position, updatedAt: plan.now })
        .where(and(eq(goalTargets.id, id as string), own)),
    ),
  ]
}

export interface GoalRows {
  readonly measures: readonly GoalMeasureRow[]
  readonly targets: readonly GoalTargetRow[]
}

/**
 * A template measure whose name the caller already uses for a measure of
 * another dimension: it can be neither reused (it measures something else)
 * nor created (the name index refuses it). `measureName` is the caller's own.
 */
export class KeyedMeasureNameTaken extends Error {
  readonly measureName: string

  constructor(measureName: string) {
    super('A template measure’s name is taken by a measure of another dimension')
    this.name = 'KeyedMeasureNameTaken'
    this.measureName = measureName
  }
}

/**
 * Find-or-create for template measures (design §4.2): a new measure carrying a
 * `key` is dropped from the insert list when the user already has that key, or
 * else a measure of the same name and dimension, and the targets naming it are
 * pointed at the existing row. Unkeyed measures are left alone. The read binds
 * `userId`, so only the caller's own measures are ever reused. A keyed measure
 * whose name the caller uses in another dimension throws `KeyedMeasureNameTaken`
 * before anything is written (#279).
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
    if (found) {
      existing.set(m.id, found.id)
      continue
    }
    const taken = owned.find((o) => o.name.toLowerCase() === m.name.toLowerCase())
    if (taken) throw new KeyedMeasureNameTaken(taken.name)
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
    ...targetInserts(db, plan),
  ])
}

/**
 * `replaceGoal`'s guard: when the goal UPDATE returned no row it casts this
 * marker to an integer, which Postgres refuses with `invalid_text_representation`
 * naming the marker. No other statement in the batch casts it, so the refusal is
 * the guard's alone; a division by zero elsewhere is not read as one (#279).
 */
const GUARD_MARKER = 'goal_not_editable'
const INVALID_TEXT_REPRESENTATION = '22P02'

/** Whether the batch was refused by that guard; drizzle may wrap the driver's error. */
function isGuardRefusal(error: unknown): boolean {
  const refused = (e: unknown): boolean => {
    const fields = e as { code?: unknown; message?: unknown } | null
    return (
      fields?.code === INVALID_TEXT_REPRESENTATION &&
      typeof fields.message === 'string' &&
      fields.message.includes(`"${GUARD_MARKER}"`)
    )
  }
  return refused(error) || refused((error as { cause?: unknown } | null)?.cause)
}

/**
 * Renames the goal, sets its kind and target date and replaces its whole
 * target list, atomically: a target carrying an `id` is edited in place (same
 * row, same `created_at`), the rest of the stored ones are deleted and the
 * ones without an id inserted. An ongoing goal has no done event, so turning
 * a milestone into one clears it.
 *
 * Answers false, with nothing written, when the goal is not the user's own
 * active one (archived, deleted or someone else's). The caller's read of
 * `archived_at` cannot decide that: neon-http has no interactive transaction,
 * so the batch cannot look at one statement's row count before sending the
 * next. Instead the goal UPDATE, matching only `archived_at IS NULL`, is a CTE
 * whose own statement casts `GUARD_MARKER` to an integer when it returned no
 * row: that raises, which fails the batch's one transaction before any target
 * or measure statement can apply. A matched row is locked until the commit,
 * so the goal cannot be archived under the statements that follow.
 */
export async function replaceGoal(db: GoalWriteDb, plan: GoalWritePlan): Promise<boolean> {
  const { userId, goalId, title, now } = plan
  const kind = plan.kind ?? 'ongoing'
  const edited = db.$with('edited').as(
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
      .where(and(eq(goals.id, goalId), eq(goals.userId, userId), isNull(goals.archivedAt)))
      .returning({ id: goals.id }),
  )
  try {
    await db.batch([
      db
        .with(edited)
        .select({
          matched: sql<null>`(case when count(*) = 0 then ${sql.raw(`'${GUARD_MARKER}'`)} end)::int`,
        })
        .from(edited),
      ...keptTargetWrites(db, plan),
      ...measureInserts(db, plan),
      ...targetInserts(db, plan),
    ])
  } catch (error) {
    if (isGuardRefusal(error)) return false
    throw error
  }
  return true
}

/**
 * True for a measure nothing refers to: no entry, no target of any goal
 * (archived ones too), and no habit link whose check-in asks for it. Read by
 * the "Unused measures" list and by the delete itself, so both mean the same.
 */
export function unusedMeasure(db: GoalWriteDb): SQL | undefined {
  const one = { one: sql`1` }
  return and(
    notExists(
      db
        .select(one)
        .from(measureEntries)
        .where(
          and(
            eq(measureEntries.measureId, measures.id),
            eq(measureEntries.userId, measures.userId),
          ),
        ),
    ),
    notExists(
      db
        .select(one)
        .from(goalTargets)
        .where(
          and(eq(goalTargets.measureId, measures.id), eq(goalTargets.userId, measures.userId)),
        ),
    ),
    notExists(
      db
        .select(one)
        .from(goalSeriesLinks)
        // By measure alone, as its FK is: that FK nulls whatever row it finds.
        .where(eq(goalSeriesLinks.promptMeasureId, measures.id)),
    ),
  )
}

export type DeleteMeasureOutcome = 'deleted' | 'in-use' | 'not-found'

/**
 * Deletes the caller's measure only while it is unused. The row is locked by
 * its own statement first: deleting a measure cascades to its entries, and a
 * lone DELETE that waited for an entry being logged would go on with the "no
 * entries" it read before the wait. After the lock, the DELETE reads afresh,
 * and an entry logged later finds no measure to point at.
 */
export async function deleteUnusedMeasure(
  db: GoalWriteDb,
  { userId, measureId }: { readonly userId: string; readonly measureId: string },
): Promise<DeleteMeasureOutcome> {
  const owned = and(eq(measures.id, measureId), eq(measures.userId, userId))
  const [locked, deleted] = await db.batch([
    db.select({ id: measures.id }).from(measures).where(owned).for('update'),
    db
      .delete(measures)
      .where(and(owned, unusedMeasure(db)))
      .returning({ id: measures.id }),
  ])
  if (locked.length === 0) return 'not-found'
  return deleted.length === 0 ? 'in-use' : 'deleted'
}
