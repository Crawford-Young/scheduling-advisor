import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { GoalTargetRow } from '@/server/goal-writes'
import {
  addMeasureEntry,
  deleteMeasure,
  deleteUser,
  goalRowCounts,
  measureEntryCount,
  seedNewUser,
  writeGoalBatch,
} from '../support/database'
import { SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON } from '../support/e2e-config'

// cybond-specs#39: createGoal writes the goal, its new measures and its
// targets with ONE drizzle `db.batch`. On neon-http that is one Neon HTTP
// transaction request ({ queries: [...] }), which the shim runs inside
// BEGIN/COMMIT and rolls back on any error. These tests run the app's own
// batch builder through that path against real Postgres 16. They prove
// drizzle's request shape and the shim's rollback; they do NOT prove Neon's
// own server behaviour, which the shim stands in for.

const STARTED_ON = '2026-12-07'
const WEEKLY: GoalTargetRow = {
  measureId: '',
  label: 'Weekly running distance',
  kind: 'above',
  window: 'week',
  aggregation: 'sum',
  comparator: null,
  value: 30,
  valueHi: null,
  baseline: null,
  startsOn: null,
  dueOn: null,
}

test.describe('goal create batch (real Postgres)', () => {
  let userId = ''

  test.beforeEach(async () => {
    test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
    userId = (await seedNewUser()).id
  })

  test.afterEach(async () => {
    if (userId) await deleteUser(userId)
  })

  function plan(targets: (measureId: string) => readonly GoalTargetRow[]) {
    const measureId = randomUUID()
    return {
      userId,
      goalId: randomUUID(),
      title: 'Run every week',
      startedOn: STARTED_ON,
      measures: [
        { id: measureId, name: 'Run distance', dimension: 'distance' as const, freeUnit: null },
      ],
      targets: targets(measureId),
      now: new Date(),
    }
  }

  test('writes the goal, the measure and every target together', async () => {
    await writeGoalBatch(
      plan((measureId) => [
        { ...WEEKLY, measureId },
        {
          ...WEEKLY,
          measureId,
          label: 'Longest run',
          kind: 'reach',
          window: 'entry',
          aggregation: 'max',
          comparator: 'gte',
          value: 32,
        },
      ]),
    )
    expect(await goalRowCounts(userId)).toEqual({ goals: 1, measures: 1, targets: 2 })
  })

  test('a target violating a CHECK rolls back the goal and the measure', async () => {
    // A range target with no high value breaks `gt_range_shape`; the goal and
    // measure inserts before it in the same batch are valid on their own.
    const broken = plan((measureId) => [
      { ...WEEKLY, measureId, kind: 'range', aggregation: 'avg' },
    ])
    await expect(writeGoalBatch(broken)).rejects.toThrow(/gt_range_shape/)
    expect(await goalRowCounts(userId)).toEqual({ goals: 0, measures: 0, targets: 0 })
  })
})

// `goal_targets_measure_user_fk` is NO ACTION DEFERRABLE INITIALLY DEFERRED
// (migration 0038): checked at commit, after every cascade from `users` has
// run, so deleting an account never trips over a target still pointing at a
// measure the same statement deletes, while a measure in use stays undeletable.
test.describe('goal foreign keys on delete (real Postgres)', () => {
  let userId = ''

  test.beforeEach(async () => {
    test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
    userId = (await seedNewUser()).id
  })

  test.afterEach(async () => {
    if (userId) await deleteUser(userId)
  })

  async function seedGoal(): Promise<{ readonly used: string; readonly unused: string }> {
    const used = randomUUID()
    const unused = randomUUID()
    await writeGoalBatch({
      userId,
      goalId: randomUUID(),
      title: 'Run every week',
      startedOn: STARTED_ON,
      measures: [
        { id: used, name: 'Run distance', dimension: 'distance', freeUnit: null },
        { id: unused, name: 'Body weight', dimension: 'mass', freeUnit: null },
      ],
      targets: [{ ...WEEKLY, measureId: used }],
      now: new Date(),
    })
    await addMeasureEntry(userId, used, 8, STARTED_ON)
    await addMeasureEntry(userId, unused, 72, STARTED_ON)
    return { used, unused }
  }

  test('deleting a user with goals, measures, targets and entries removes them all', async () => {
    await seedGoal()
    expect(await goalRowCounts(userId)).toEqual({ goals: 1, measures: 2, targets: 1 })
    await deleteUser(userId)
    expect(await goalRowCounts(userId)).toEqual({ goals: 0, measures: 0, targets: 0 })
    expect(await measureEntryCount(userId)).toBe(0)
  })

  test('a measure in use by a target cannot be deleted; an unused one can', async () => {
    const { used, unused } = await seedGoal()
    // drizzle wraps the driver's error; the Postgres one is its cause.
    const refused: unknown = await deleteMeasure(userId, used).then(
      () => null,
      (error: unknown) => error,
    )
    expect(refused).toMatchObject({
      cause: {
        code: '23503',
        message: expect.stringContaining('goal_targets_measure_user_fk'),
      },
    })
    expect(await goalRowCounts(userId)).toEqual({ goals: 1, measures: 2, targets: 1 })
    expect(await measureEntryCount(userId)).toBe(2)
    await deleteMeasure(userId, unused)
    expect(await goalRowCounts(userId)).toEqual({ goals: 1, measures: 1, targets: 1 })
    expect(await measureEntryCount(userId)).toBe(1)
  })
})
