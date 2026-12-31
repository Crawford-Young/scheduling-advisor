import { and, eq, inArray, isNull, notExists, or, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { NeonHttpDatabase } from 'drizzle-orm/neon-http'
import type * as schema from '@/db/schema'
import { goalSeriesLinks, goalTargets, goals, measureEntries, measures } from '@/db/schema'
import type { AddedTarget, GoalEditWrites } from '@/lib/goals/goal-edit'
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

/** A measure sent again under its id is the one already there, so a repeated save adds none. */
function measureInserts(
  db: GoalWriteDb,
  plan: Pick<GoalWritePlan, 'userId' | 'measures' | 'now'>,
): Query[] {
  if (plan.measures.length === 0) return []
  const { userId, now } = plan
  return [
    db
      .insert(measures)
      .values(
        plan.measures.map((m) => ({
          ...m,
          key: m.key ?? null,
          userId,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing({ target: measures.id }),
  ]
}

export interface AddedTargetRow
  extends Omit<GoalTargetRow, 'id'>, Pick<AddedTarget, 'id' | 'position'> {}

/** One edit's writes: only what it names is touched. */
export interface GoalEditPlan extends Omit<GoalEditWrites, 'added'> {
  readonly added: readonly AddedTargetRow[]
  readonly userId: string
  readonly goalId: string
  /**
   * The goal's `updated_at` when this edit was merged with it, as Postgres writes
   * it: a JS Date would drop its microseconds and never match.
   */
  readonly asRead: string
  /** New measures the added targets use. */
  readonly measures: readonly GoalMeasureRow[]
  readonly now: Date
}

/**
 * Deletes, edits and adds the targets the plan names, each bound to the goal
 * AND the user; the rest keep their rows and places. An added one takes the
 * place the merge gave it, still free because the goal is as it was read (the
 * guard below). An id already stored is left as it is, so one request that
 * arrives twice adds nothing.
 */
function targetEdits(db: GoalWriteDb, plan: GoalEditPlan): Query[] {
  const { userId, goalId, now } = plan
  const own = and(eq(goalTargets.goalId, goalId), eq(goalTargets.userId, userId))
  return [
    ...(plan.removed.length === 0
      ? []
      : [db.delete(goalTargets).where(and(own, inArray(goalTargets.id, [...plan.removed])))]),
    ...measureInserts(db, plan),
    ...plan.edited.map(({ id, set }) =>
      db
        .update(goalTargets)
        .set({ ...set, updatedAt: now })
        .where(and(eq(goalTargets.id, id), own)),
    ),
    ...(plan.added.length === 0
      ? []
      : [
          db
            .insert(goalTargets)
            .values(
              plan.added.map((target) => ({
                ...target,
                userId,
                goalId,
                createdAt: now,
                updatedAt: now,
              })),
            )
            .onConflictDoNothing({ target: goalTargets.id }),
        ]),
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
    db.insert(goalTargets).values(
      plan.targets.map((target, position) => ({
        ...target,
        userId: plan.userId,
        goalId: plan.goalId,
        position,
        createdAt: plan.now,
        updatedAt: plan.now,
      })),
    ),
  ])
}

/**
 * `writeGoalEdit`'s guard: when the goal UPDATE returned no row it casts this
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
 * Writes one edit of a goal, atomically: the goal fields it names and the
 * targets it edits, adds and removes. An ongoing goal has no target date and no
 * done event, so an edit that makes a milestone ongoing clears both.
 *
 * Answers false, with nothing written, when the goal is not the user's own
 * active one as it was read (`asRead`): every writer of a goal or its targets
 * bumps `goals.updated_at`, so a change, an archive or a delete since then does
 * not match. The caller's read cannot decide that: neon-http has no interactive
 * transaction, so the batch cannot look at one statement's row count before
 * sending the next. Instead the goal UPDATE, matching only that row, is a CTE
 * whose own statement casts `GUARD_MARKER` to an integer when it returned no
 * row: that raises, which fails the batch's one transaction before any target
 * or measure statement can apply. A matched row is locked until the commit,
 * so the goal cannot change under the statements that follow.
 */
export async function writeGoalEdit(db: GoalWriteDb, plan: GoalEditPlan): Promise<boolean> {
  const edited = db.$with('edited').as(
    db
      .update(goals)
      .set({
        ...plan.goal,
        ...(plan.goal.kind === 'ongoing' ? { targetDate: null, doneEventId: null } : {}),
        updatedAt: plan.now,
      })
      .where(
        and(
          eq(goals.id, plan.goalId),
          eq(goals.userId, plan.userId),
          isNull(goals.archivedAt),
          sql`${goals.updatedAt} = ${plan.asRead}::timestamptz`,
        ),
      )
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
      ...targetEdits(db, plan),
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
