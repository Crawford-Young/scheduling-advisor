import { describe, expect, it, vi } from 'vitest'

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: { name: string }, val: unknown) => ({ eq: [col.name, val] }),
  or: (...args: unknown[]) => ({ or: args }),
  inArray: (col: { name?: string }, vals: unknown) => ({ in: [col.name ?? 'lower(name)', vals] }),
  notInArray: (col: { name: string }, vals: unknown) => ({ notIn: [col.name, vals] }),
  isNull: (col: { name: string }) => ({ isNull: col.name }),
}))
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { goalTargets, goals, measures } from '@/db/schema'
import {
  deleteUnusedMeasure,
  KeyedMeasureNameTaken,
  replaceGoal,
  resolveKeyedMeasures,
  writeNewGoal,
  type GoalWriteDb,
  type GoalWritePlan,
} from './goal-writes'

// A recording stand-in for drizzle: each builder call returns a tagged query
// object, so the test can read the batch's statements in order.
function fakeDb(owned: unknown[] = []): {
  db: GoalWriteDb
  batch: ReturnType<typeof vi.fn>
  selectWhere: ReturnType<typeof vi.fn>
} {
  const batch = vi.fn().mockResolvedValue([])
  const selectWhere = vi.fn().mockResolvedValue(owned)
  const db = {
    select: () => ({ from: () => ({ where: selectWhere }) }),
    insert: (table: unknown) => ({
      values: (values: unknown) => ({ op: 'insert', table, values }),
    }),
    update: (table: unknown) => ({
      set: (set: unknown) => ({
        where: (where: unknown) => {
          const query = { op: 'update', table, set, where }
          return { ...query, returning: (returned: unknown) => ({ ...query, returned }) }
        },
      }),
    }),
    // A CTE and the select reading it: the statement stays the CTE's own query,
    // tagged with what the outer select computes from its rows.
    $with: (alias: string) => ({ as: (query: object) => ({ alias, query }) }),
    with: (cte: { query: object }) => ({
      select: (guard: unknown) => ({
        from: (source: unknown) => ({ ...cte.query, guard, reads: source === cte }),
      }),
    }),
    delete: (table: unknown) => ({ where: (where: unknown) => ({ op: 'delete', table, where }) }),
    batch,
  }
  return { db: db as unknown as GoalWriteDb, batch, selectWhere }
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
/** What Postgres answers when `replaceGoal`'s guard matched no goal (measured on Postgres 16). */
const GUARD_REFUSAL = Object.assign(
  new Error('invalid input syntax for type integer: "goal_not_editable"'),
  { code: '22P02' },
)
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
      targetDate: null,
      templateKeys: [],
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
        key: null,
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

  it('writes a milestone with its target date, template keys and keyed measures', async () => {
    const { db, batch } = fakeDb()
    await writeNewGoal(db, {
      ...PLAN,
      kind: 'milestone',
      targetDate: '2027-04-04',
      templateKeys: ['marathon'],
      measures: [{ ...PLAN.measures[0]!, key: 'run_distance' }],
      startedOn: '2026-12-07',
    })
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries[0]?.values).toMatchObject({
      kind: 'milestone',
      targetDate: '2027-04-04',
      templateKeys: ['marathon'],
    })
    expect(queries[1]?.values).toMatchObject([{ id: 'm-1', key: 'run_distance' }])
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
    // An ongoing goal has no target date and no done event; provenance is kept.
    expect(queries[0]?.set).toEqual({
      title: 'Run every week',
      kind: 'ongoing',
      targetDate: null,
      doneEventId: null,
      updatedAt: NOW,
    })
    // Both the update and the delete bind the goal id AND the session user; the
    // update matches only a goal that is not archived.
    expect(queries[0]?.where).toEqual({
      and: [{ eq: ['id', 'g-1'] }, { eq: ['user_id', 'user-1'] }, { isNull: 'archived_at' }],
    })
    expect(queries[1]?.where).toEqual({
      and: [{ eq: ['goal_id', 'g-1'] }, { eq: ['user_id', 'user-1'] }],
    })
  })

  it('fails the whole batch when the goal update matched no row', async () => {
    const { db, batch } = fakeDb()
    expect(await replaceGoal(db, PLAN)).toBe(true)
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    // The first statement casts a marker to an integer when the goal update
    // returned no row, in the update's own statement: zero rows raise, and the
    // transaction rolls back. A matched row casts null, which raises nothing.
    const guard = queries[0] as { guard: { matched: never }; reads: boolean; returned: object }
    expect(Object.keys(guard.returned)).toEqual(['id'])
    expect(guard.reads).toBe(true)
    expect(new PgDialect().sqlToQuery(guard.guard.matched)).toEqual({
      sql: "(case when count(*) = 0 then 'goal_not_editable' end)::int",
      params: [],
    })
  })

  it('answers false, not a failure, when that guard refused the batch', async () => {
    const { db, batch } = fakeDb()
    batch.mockRejectedValueOnce(GUARD_REFUSAL)
    expect(await replaceGoal(db, PLAN)).toBe(false)
    // drizzle may wrap the driver's error.
    batch.mockRejectedValueOnce(new Error('Failed query', { cause: GUARD_REFUSAL }))
    expect(await replaceGoal(db, PLAN)).toBe(false)
  })

  it('propagates a failure that only looks like the guard’s: its code or its marker alone', async () => {
    const { db, batch } = fakeDb()
    // A division by zero anywhere in the batch is not the guard (#279).
    const division = Object.assign(new Error('division by zero'), { code: '22012' })
    batch.mockRejectedValueOnce(division)
    await expect(replaceGoal(db, PLAN)).rejects.toBe(division)
    // Another bad integer is not the guard either.
    const other = Object.assign(new Error('invalid input syntax for type integer: "x"'), {
      code: '22P02',
    })
    batch.mockRejectedValueOnce(other)
    await expect(replaceGoal(db, PLAN)).rejects.toBe(other)
    // Nor is the marker under another code.
    const marked = Object.assign(new Error(GUARD_REFUSAL.message), { code: '23514' })
    batch.mockRejectedValueOnce(new Error('Failed query', { cause: marked }))
    await expect(replaceGoal(db, PLAN)).rejects.toThrow('Failed query')
  })

  it('propagates any other batch failure (the caller maps it)', async () => {
    const { db, batch } = fakeDb()
    batch.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }))
    await expect(replaceGoal(db, PLAN)).rejects.toThrow('duplicate key')
    batch.mockRejectedValueOnce(null)
    await expect(replaceGoal(db, PLAN)).rejects.toBeNull()
  })

  it('skips the measures insert when there are no new measures', async () => {
    const { db, batch } = fakeDb()
    await replaceGoal(db, { ...PLAN, measures: [] })
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries.map((q) => q.op)).toEqual(['update', 'delete', 'insert'])
  })
})

describe('replaceGoal on a milestone', () => {
  it('sets the kind, target date and sent template keys, and keeps the done event', async () => {
    const { db, batch } = fakeDb()
    await replaceGoal(db, {
      ...PLAN,
      kind: 'milestone',
      targetDate: '2027-04-04',
      templateKeys: ['marathon'],
    })
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries[0]?.set).toEqual({
      title: 'Run every week',
      kind: 'milestone',
      targetDate: '2027-04-04',
      templateKeys: ['marathon'],
      updatedAt: NOW,
    })
  })
})

describe('replaceGoal keeping targets', () => {
  const OWN_TARGETS = { and: [{ eq: ['goal_id', 'g-1'] }, { eq: ['user_id', 'user-1'] }] }
  const kept = { ...TARGET, id: 't-1', label: 'Kept', baseline: 82 }
  const added = { ...TARGET, label: 'Added' }

  it('edits a kept target in place and deletes only the others, in ONE batch', async () => {
    const { db, batch } = fakeDb()
    await replaceGoal(db, { ...PLAN, measures: [], targets: [added, kept] })
    expect(batch).toHaveBeenCalledTimes(1)
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries.map((q) => [q.op, q.table])).toEqual([
      ['update', goals],
      ['delete', goalTargets],
      ['update', goalTargets],
      ['update', goalTargets],
      ['insert', goalTargets],
    ])
    // Every target but the kept one goes, bound to the goal AND the user.
    expect(queries[1]?.where).toEqual({
      and: [OWN_TARGETS, { notIn: ['id', ['t-1']] }],
    })
    // The kept rows are parked past every final position, so no order of
    // updates can trip the (goal_id, position) unique constraint.
    expect(queries[2]?.where).toEqual(OWN_TARGETS)
    expect(Object.keys(queries[2]?.set as object)).toEqual(['position'])
    // The row keeps its id and created_at: neither is in the SET.
    expect(queries[3]?.set).toEqual({
      ...TARGET,
      label: 'Kept',
      baseline: 82,
      position: 1,
      updatedAt: NOW,
    })
    expect(queries[3]?.where).toEqual({ and: [{ eq: ['id', 't-1'] }, OWN_TARGETS] })
    expect(queries[4]?.values).toEqual([
      { ...added, userId: 'user-1', goalId: 'g-1', position: 0, createdAt: NOW, updatedAt: NOW },
    ])
  })

  it('inserts nothing when every target is kept', async () => {
    const { db, batch } = fakeDb()
    await replaceGoal(db, { ...PLAN, measures: [], targets: [kept] })
    const [queries] = batch.mock.calls[0] as [Array<Record<string, unknown>>]
    expect(queries.map((q) => [q.op, q.table])).toEqual([
      ['update', goals],
      ['delete', goalTargets],
      ['update', goalTargets],
      ['update', goalTargets],
    ])
  })
})

describe('resolveKeyedMeasures', () => {
  const RUN = { id: 'm-1', name: 'Run distance', dimension: 'distance', freeUnit: null } as const
  const KEYED = { ...RUN, key: 'run_distance' } as const
  const rows = { measures: [KEYED], targets: [TARGET, { ...TARGET, measureId: 'm-9' }] }

  it('reads nothing and changes nothing when no new measure carries a key', async () => {
    const { db, selectWhere } = fakeDb()
    const plain = { measures: [RUN, { ...RUN, id: 'm-2', key: null }], targets: [TARGET] }
    expect(await resolveKeyedMeasures(db, 'user-1', plain)).toEqual(plain)
    expect(selectWhere).not.toHaveBeenCalled()
  })

  it('keeps a keyed measure as new when the caller has none like it', async () => {
    const { db, selectWhere } = fakeDb([])
    expect(await resolveKeyedMeasures(db, 'user-1', rows)).toEqual(rows)
    // Owner-bound: the caller's rows with that key, or that name.
    expect(selectWhere).toHaveBeenCalledWith({
      and: [
        { eq: ['user_id', 'user-1'] },
        { or: [{ in: ['key', ['run_distance']] }, { in: ['lower(name)', ['run distance']] }] },
      ],
    })
  })

  it('reuses the caller’s measure with that key and remaps its targets', async () => {
    const owned = [
      { id: 'named', key: null, name: 'Run distance', dimension: 'distance' },
      { id: 'keyed', key: 'run_distance', name: 'Running', dimension: 'distance' },
    ]
    const { db } = fakeDb(owned)
    expect(await resolveKeyedMeasures(db, 'user-1', rows)).toEqual({
      measures: [],
      targets: [
        { ...TARGET, measureId: 'keyed' },
        { ...TARGET, measureId: 'm-9' },
      ],
    })
  })

  it('falls back to the caller’s same-name, same-dimension measure', async () => {
    const owned = [{ id: 'named', key: null, name: 'RUN Distance', dimension: 'distance' }]
    const { db } = fakeDb(owned)
    const result = await resolveKeyedMeasures(db, 'user-1', rows)
    expect(result.measures).toEqual([])
    expect(result.targets[0]?.measureId).toBe('named')
  })

  it('refuses a same-name measure of another dimension, naming it, rather than reuse it', async () => {
    const owned = [{ id: 'named', key: null, name: 'RUN distance', dimension: 'duration' }]
    const { db } = fakeDb(owned)
    const refusal = await resolveKeyedMeasures(db, 'user-1', rows).catch((e: unknown) => e)
    expect(refusal).toBeInstanceOf(KeyedMeasureNameTaken)
    // The caller's own measure, as they named it: the one to tell them about.
    expect(refusal).toMatchObject({ measureName: 'RUN distance' })
  })

  it('reuses the keyed measure over a same-name one of another dimension', async () => {
    // The key wins: a same-name measure in another dimension is no clash then.
    const owned = [
      { id: 'named', key: null, name: 'Run distance', dimension: 'duration' },
      { id: 'keyed', key: 'run_distance', name: 'Running', dimension: 'distance' },
    ]
    const { db } = fakeDb(owned)
    const result = await resolveKeyedMeasures(db, 'user-1', rows)
    expect(result.targets[0]?.measureId).toBe('keyed')
  })

  it('resolves each keyed measure on its own and leaves unkeyed ones new', async () => {
    const sleep = { id: 'm-2', name: 'Sleep', dimension: 'duration', freeUnit: null, key: 'sleep' }
    const plain = { id: 'm-3', name: 'Mood', dimension: 'count', freeUnit: null } as const
    const owned = [{ id: 'keyed', key: 'run_distance', name: 'Running', dimension: 'distance' }]
    const { db } = fakeDb(owned)
    const result = await resolveKeyedMeasures(db, 'user-1', {
      measures: [KEYED, sleep, plain] as never,
      targets: [TARGET, { ...TARGET, measureId: 'm-2' }, { ...TARGET, measureId: 'm-3' }],
    })
    expect(result.measures).toEqual([sleep, plain])
    expect(result.targets.map((t) => t.measureId)).toEqual(['keyed', 'm-2', 'm-3'])
  })
})

// The statements themselves, and the races, run on Postgres in
// tests/integration/measure-delete.pg.test.ts.
describe('deleteUnusedMeasure', () => {
  const ROW = { id: 'm-1' }

  function deleteDb(answer: unknown[][]): {
    db: GoalWriteDb
    batch: ReturnType<typeof vi.fn>
    lock: ReturnType<typeof vi.fn>
  } {
    const batch = vi.fn().mockResolvedValue(answer)
    const lock = vi.fn(() => 'locked select')
    const db = {
      select: () => ({ from: () => ({ where: () => ({ for: lock, getSQL: () => sql`x` }) }) }),
      delete: () => ({ where: () => ({ returning: () => 'delete' }) }),
      batch,
    }
    return { db: db as unknown as GoalWriteDb, batch, lock }
  }

  it.each([
    ['deleted', [[ROW], [ROW]]],
    ['in-use', [[ROW], []]],
    ['not-found', [[], []]],
  ])('answers %s from the rows the lock and the delete matched', async (outcome, answer) => {
    const { db, batch, lock } = deleteDb(answer)
    expect(await deleteUnusedMeasure(db, { userId: 'user-1', measureId: 'm-1' })).toBe(outcome)
    expect(lock).toHaveBeenCalledWith('update')
    expect(batch).toHaveBeenCalledWith(['locked select', 'delete'])
  })
})
