import { describe, expect, it, vi } from 'vitest'

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: { name: string }, val: unknown) => ({ eq: [col.name, val] }),
}))
import { goalTargets, goals, measures } from '@/db/schema'
import { replaceGoal, writeNewGoal, type GoalWriteDb, type GoalWritePlan } from './goal-writes'

// A recording stand-in for drizzle: each builder call returns a tagged query
// object, so the test can read the batch's statements in order.
function fakeDb(): { db: GoalWriteDb; batch: ReturnType<typeof vi.fn> } {
  const batch = vi.fn().mockResolvedValue([])
  const db = {
    insert: (table: unknown) => ({
      values: (values: unknown) => ({ op: 'insert', table, values }),
    }),
    update: (table: unknown) => ({
      set: (set: unknown) => ({ where: (where: unknown) => ({ op: 'update', table, set, where }) }),
    }),
    delete: (table: unknown) => ({ where: (where: unknown) => ({ op: 'delete', table, where }) }),
    batch,
  }
  return { db: db as unknown as GoalWriteDb, batch }
}

const NOW = new Date('2026-12-08T03:00:00Z')
const TARGET = {
  measureId: 'm-1',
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
} as const
const PLAN: GoalWritePlan = {
  userId: 'user-1',
  goalId: 'g-1',
  title: 'Run every week',
  measures: [{ id: 'm-1', name: 'Run distance', dimension: 'distance', freeUnit: null }],
  targets: [TARGET, { ...TARGET, label: 'Second' }],
  now: NOW,
}

describe('writeNewGoal', () => {
  it('writes the goal, its new measures and its targets in ONE batch, in that order', async () => {
    const { db, batch } = fakeDb()
    await writeNewGoal(db, { ...PLAN, startedOn: '2026-12-07' })
    expect(batch).toHaveBeenCalledTimes(1)
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries.map((q) => q.table)).toEqual([goals, measures, goalTargets])
    expect(queries[0]?.values).toEqual({
      id: 'g-1',
      userId: 'user-1',
      title: 'Run every week',
      kind: 'ongoing',
      startedOn: '2026-12-07',
      createdAt: NOW,
      updatedAt: NOW,
    })
    expect(queries[1]?.values).toEqual([
      {
        id: 'm-1',
        userId: 'user-1',
        name: 'Run distance',
        dimension: 'distance',
        freeUnit: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ])
    expect(queries[2]?.values).toEqual([
      { ...TARGET, userId: 'user-1', goalId: 'g-1', position: 0, createdAt: NOW, updatedAt: NOW },
      {
        ...TARGET,
        label: 'Second',
        userId: 'user-1',
        goalId: 'g-1',
        position: 1,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ])
  })

  it('skips the measures insert when every target reads an existing measure', async () => {
    const { db, batch } = fakeDb()
    await writeNewGoal(db, { ...PLAN, measures: [], startedOn: '2026-12-07' })
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries.map((q) => q.table)).toEqual([goals, goalTargets])
  })

  it('propagates a batch failure (the caller maps it)', async () => {
    const { db, batch } = fakeDb()
    batch.mockRejectedValue(new Error('check violation'))
    await expect(writeNewGoal(db, { ...PLAN, startedOn: '2026-12-07' })).rejects.toThrow(
      'check violation',
    )
  })
})

describe('replaceGoal', () => {
  it('updates the title, swaps the targets and adds new measures in ONE batch, owner-bound', async () => {
    const { db, batch } = fakeDb()
    await replaceGoal(db, PLAN)
    expect(batch).toHaveBeenCalledTimes(1)
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries.map((q) => [q.op, q.table])).toEqual([
      ['update', goals],
      ['delete', goalTargets],
      ['insert', measures],
      ['insert', goalTargets],
    ])
    expect(queries[0]?.set).toEqual({ title: 'Run every week', updatedAt: NOW })
    // Both the update and the delete bind the goal id AND the session user.
    expect(queries[0]?.where).toEqual({
      and: [{ eq: ['id', 'g-1'] }, { eq: ['user_id', 'user-1'] }],
    })
    expect(queries[1]?.where).toEqual({
      and: [{ eq: ['goal_id', 'g-1'] }, { eq: ['user_id', 'user-1'] }],
    })
  })

  it('skips the measures insert when there are no new measures', async () => {
    const { db, batch } = fakeDb()
    await replaceGoal(db, { ...PLAN, measures: [] })
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries.map((q) => q.op)).toEqual(['update', 'delete', 'insert'])
  })
})
