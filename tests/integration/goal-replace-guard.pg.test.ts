import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// `writeGoalEdit`'s in-batch guard against a real Postgres through the Neon shim
// (#279; docs/agents/goals.md, slice 3 server side): the goal UPDATE is a CTE
// whose SELECT casts a marker to an integer when it matched no row, and only
// that error (22P02 naming the marker) reads as "not editable". Nothing is
// mocked but server-only: the error's shape through the driver is the point.
// Any other failure of the batch must throw, not read as a refusal: a
// division by zero (what the old `1 / count(*)` guard was matched by), raised
// here by a test-only trigger on goal_targets, and a 22P02 that does not name
// the marker. A target that breaks a CHECK rolls the whole edit back (#228).

vi.mock('server-only', () => ({}))

import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { goals, goalTargets, users } from '@/db/schema'
import {
  writeGoalEdit,
  writeNewGoal,
  type GoalEditPlan,
  type GoalWritePlan,
} from '@/server/goal-writes'
import { goalAsRead, goalRowCounts, goalTargetRows, resetDatabase } from '../e2e/support/database'

const OWNER = '7a000000-0000-4000-8000-00000000007a'
const DAY_MS = 86_400_000
const ISO_DATE_LENGTH = 10
const STARTED_DAYS_AGO = 14
const KM = 30
/** The label the test-only trigger fails on, with `division_by_zero`. */
const FAILING_LABEL = 'Divides by zero'
/** A measure id Postgres cannot read as a uuid: 22P02, without the guard's marker. */
const NOT_A_UUID = 'not-a-uuid'

function dateIn(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString().slice(0, ISO_DATE_LENGTH)
}

/** A goal with one new measure and one weekly target, written by the app's create batch. */
async function seedGoal(title: string): Promise<{ goalId: string; measureId: string }> {
  const goalId = randomUUID()
  const measureId = randomUUID()
  await writeNewGoal(db, {
    userId: OWNER,
    goalId,
    title,
    startedOn: dateIn(-STARTED_DAYS_AGO),
    measures: [{ id: measureId, name: `${title} km`, dimension: 'distance', freeUnit: null }],
    targets: [target(measureId)],
    now: new Date(),
  })
  return { goalId, measureId }
}

function target(measureId: string): GoalWritePlan['targets'][number] {
  return {
    measureId,
    label: 'Weekly',
    kind: 'above',
    window: 'week',
    aggregation: 'sum',
    comparator: null,
    value: KM,
    valueHi: null,
    baseline: null,
    startsOn: null,
    dueOn: null,
  }
}

type Edit = Omit<GoalEditPlan, 'asRead'>

/** The app's own edit batch, on the goal as it is now. */
async function write(plan: Edit): Promise<boolean> {
  return writeGoalEdit(db, { ...plan, asRead: await goalAsRead(plan.goalId) })
}

function edit(goalId: string, measureId: string, title: string, label = 'Weekly'): Edit {
  return {
    userId: OWNER,
    goalId,
    goal: { title },
    measures: [],
    edited: [],
    added: [{ ...target(measureId), label, id: randomUUID(), position: 1 }],
    removed: [],
    now: new Date(),
  }
}

async function titleOf(goalId: string): Promise<string | undefined> {
  const [row] = await db.select({ title: goals.title }).from(goals).where(eq(goals.id, goalId))
  return row?.title
}

describe('writeGoalEdit on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values({ id: OWNER, email: 'replace-guard-owner@example.com' })
    await db.execute(
      sql.raw(`create function replace_guard_divide() returns trigger language plpgsql as $$
        begin
          raise exception 'not the guard' using errcode = 'division_by_zero';
        end $$`),
    )
    await db.execute(
      sql.raw(`create trigger replace_guard_divide before insert or update on goal_targets
        for each row when (new.label = '${FAILING_LABEL}') execute function replace_guard_divide()`),
    )
  })

  afterAll(async () => {
    await db.execute(sql.raw('drop trigger if exists replace_guard_divide on goal_targets'))
    await db.execute(sql.raw('drop function if exists replace_guard_divide()'))
  })

  it('edits an active goal', async () => {
    const { goalId, measureId } = await seedGoal('Active')
    expect(await write(edit(goalId, measureId, 'Active, renamed'))).toBe(true)
    const [row] = await db.select({ title: goals.title }).from(goals).where(eq(goals.id, goalId))
    expect(row?.title).toBe('Active, renamed')
  })

  it('answers false for an archived goal and writes nothing', async () => {
    const { goalId, measureId } = await seedGoal('Archived')
    await db.update(goals).set({ archivedAt: new Date() }).where(eq(goals.id, goalId))
    expect(await write(edit(goalId, measureId, 'Archived, renamed'))).toBe(false)
    const [row] = await db.select({ title: goals.title }).from(goals).where(eq(goals.id, goalId))
    expect(row?.title).toBe('Archived')
    const targets = await db
      .select({ id: goalTargets.id })
      .from(goalTargets)
      .where(eq(goalTargets.goalId, goalId))
    expect(targets).toHaveLength(1)
  })

  it('answers false for an archived goal when a bound value is part of the marker', async () => {
    // Bound values are withheld from the error's message (src/db/query-errors.ts); the marker is
    // written in the SQL text itself, so a title or label inside it must not garble it.
    const { goalId, measureId } = await seedGoal('Archived marker')
    await db.update(goals).set({ archivedAt: new Date() }).where(eq(goals.id, goalId))
    expect(await write(edit(goalId, measureId, 'goal'))).toBe(false)
    expect(await write(edit(goalId, measureId, 'Renamed', 'edit'))).toBe(false)
    expect(await write(edit(goalId, measureId, 'not_editable', 'goal_not'))).toBe(false)
    expect(await titleOf(goalId)).toBe('Archived marker')
  })

  it('answers false for a goal that is gone', async () => {
    expect(await write(edit(randomUUID(), randomUUID(), 'Nobody’s'))).toBe(false)
  })

  it('throws a division by zero that is not the guard, and writes nothing', async () => {
    const { goalId, measureId } = await seedGoal('Divided')
    const failing = edit(goalId, measureId, 'Divided, renamed', FAILING_LABEL)
    await expect(write(failing)).rejects.toMatchObject({
      cause: { code: '22012', message: 'not the guard' },
    })
    expect(await titleOf(goalId)).toBe('Divided')
  })

  it('rolls back a whole edit when one target breaks a CHECK', async () => {
    // The create batch's rollback case (tests/e2e/signed-in/goals-batch.spec.ts), for an edit: the
    // rename, the new measure, the kept target's update and the dropped target's delete all come
    // before the broken target in the same batch and are valid on their own.
    const goalId = randomUUID()
    const measureId = randomUUID()
    await writeNewGoal(db, {
      userId: OWNER,
      goalId,
      title: 'Checked',
      startedOn: dateIn(-STARTED_DAYS_AGO),
      measures: [{ id: measureId, name: 'Checked km', dimension: 'distance', freeUnit: null }],
      targets: [
        { ...target(measureId), label: 'Kept' },
        { ...target(measureId), label: 'Dropped' },
      ],
      now: new Date(),
    })
    const before = await goalTargetRows(goalId)
    const counts = await goalRowCounts(OWNER)
    const added = randomUUID()
    const broken: Edit = {
      ...edit(goalId, measureId, 'Checked, renamed'),
      measures: [{ id: added, name: 'Checked pages', dimension: 'count', freeUnit: null }],
      edited: [{ id: before[0]!.id, set: { label: 'Kept, renamed' } }],
      added: [
        { ...target(added), id: randomUUID(), label: 'New', position: 2 },
        // A range target with no high value breaks `gt_range_shape`.
        {
          ...target(measureId),
          id: randomUUID(),
          label: 'Broken',
          position: 3,
          kind: 'range',
          aggregation: 'avg',
        },
      ],
      removed: [before[1]!.id],
    }
    await expect(write(broken)).rejects.toMatchObject({
      cause: { constraint: 'gt_range_shape', message: expect.stringMatching(/"gt_range_shape"/) },
    })
    expect(await titleOf(goalId)).toBe('Checked')
    expect(await goalTargetRows(goalId)).toEqual(before)
    expect(await goalRowCounts(OWNER)).toEqual(counts)
  })

  it('throws an invalid-text error that does not name the marker, and writes nothing', async () => {
    const { goalId } = await seedGoal('Malformed')
    const failing = edit(goalId, NOT_A_UUID, 'Malformed, renamed')
    // The bad value Postgres echoes is withheld from the error (src/db/query-errors.ts).
    await expect(write(failing)).rejects.toMatchObject({
      cause: { code: '22P02', message: expect.not.stringContaining(NOT_A_UUID) },
    })
    expect(await titleOf(goalId)).toBe('Malformed')
  })
})

describe('writeGoalEdit beside another edit', () => {
  it('writes nothing over a goal written since it was read, by a microsecond too', async () => {
    const { goalId, measureId } = await seedGoal('Read')
    await db
      .update(goals)
      .set({ updatedAt: sql`'2026-12-01 10:00:00.123456+00'::timestamptz` })
      .where(eq(goals.id, goalId))
    const renamed = edit(goalId, measureId, 'Read, renamed')
    const older = { ...renamed, asRead: '2026-12-01 10:00:00.123455+00' }
    expect(await writeGoalEdit(db, older)).toBe(false)
    expect(await titleOf(goalId)).toBe('Read')
    expect(await write(renamed)).toBe(true)
  })

  it('leaves rows it does not name, and adds a target once however often it is sent', async () => {
    const { goalId, measureId } = await seedGoal('Beside')
    const own = eq(goalTargets.goalId, goalId)
    const [kept] = await db.select().from(goalTargets).where(own)
    const add = edit(goalId, measureId, 'Beside', 'Added')
    expect(await write(add)).toBe(true)
    expect(await write(add)).toBe(true)
    const change = { ...add, added: [], goal: {}, edited: [{ id: kept!.id, set: { value: 41 } }] }
    expect(await write(change)).toBe(true)
    const rows = await db.select().from(goalTargets).where(own).orderBy(goalTargets.position)
    expect(rows.map((t) => [t.label, t.value, t.position])).toEqual([
      [kept!.label, 41, 0],
      ['Added', kept!.value, 1],
    ])
    expect(await write({ ...change, edited: [], removed: [kept!.id] })).toBe(true)
    expect(await db.select({ label: goalTargets.label }).from(goalTargets).where(own)).toEqual([
      { label: 'Added' },
    ])
  })
})
