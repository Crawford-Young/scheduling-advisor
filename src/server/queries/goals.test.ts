import { beforeEach, describe, expect, it, vi } from 'vitest'

// A recording drizzle stand-in: every select chain resolves to the rows queued
// for its table, and each chain's predicate is kept for the owner assertions.
const state = vi.hoisted(() => ({
  rows: new Map<string, unknown[][]>(),
  chains: [] as { table: string; where: unknown; limit?: number }[],
}))

vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: (table: { _: string }) => {
        const chain: { table: string; where: unknown; limit?: number } = {
          table: table._,
          where: undefined,
        }
        state.chains.push(chain)
        const queue = state.rows.get(table._) ?? []
        const builder = {
          where: (where: unknown) => ((chain.where = where), builder),
          orderBy: () => builder,
          limit: (n: number) => ((chain.limit = n), builder),
          then: (resolve: (rows: unknown[]) => unknown) => resolve(queue.shift() ?? []),
        }
        return builder
      },
    }),
  },
}))
vi.mock('@/db/schema', () => {
  const table = (name: string, cols: string[]): Record<string, unknown> =>
    Object.fromEntries([['_', name], ...cols.map((c) => [c, `${name}.${c}`])])
  return {
    goals: table('goals', [
      'id',
      'userId',
      'title',
      'startedOn',
      'targetDate',
      'archivedAt',
      'createdAt',
    ]),
    goalTargets: table('goalTargets', ['userId', 'goalId', 'position']),
    measures: table('measures', ['id', 'userId', 'name']),
    measureEntries: table('measureEntries', [
      'userId',
      'measureId',
      'localDate',
      'occurredAt',
      'createdAt',
    ]),
    users: table('users', ['id', 'massUnit', 'distanceUnit']),
  }
})
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  inArray: (col: unknown, vals: unknown) => ({ in: [col, vals] }),
  isNull: (col: unknown) => ({ isNull: col }),
  isNotNull: (col: unknown) => ({ isNotNull: col }),
  asc: (col: unknown) => col,
  desc: (col: unknown) => col,
}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))

import { auth } from '@/auth'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { MAX_ENTRIES_READ } from '@/lib/schemas/goals'
import { getArchivedGoals, getGoal, getGoals, getMeasureList, getUnitPrefs } from './goals'

const USER = 'user-1'
const GOAL_ID = '33333333-3333-4333-8333-333333333333'
const GOAL = {
  id: GOAL_ID,
  title: 'Run',
  startedOn: '2027-01-03',
  targetDate: null,
  archivedAt: null,
}
const TARGET = {
  id: 't-1',
  goalId: GOAL_ID,
  measureId: 'm-1',
  position: 0,
  label: 'Weekly',
  kind: 'above',
}
const MEASURE = { id: 'm-1', name: 'Run distance', dimension: 'distance', freeUnit: null }
const OCCURRED = new Date('2027-02-14T12:00:00Z')
const NEWER = {
  id: 'e-2',
  value: 10,
  localDate: '2027-02-16',
  occurredAt: OCCURRED,
  createdAt: OCCURRED,
}
const OLDER = { ...NEWER, id: 'e-1', value: 8, localDate: '2027-02-14' }

function queue(table: string, ...results: unknown[][]): void {
  state.rows.set(table, results)
}

beforeEach(() => {
  state.rows.clear()
  state.chains.length = 0
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(getViewerTimeZone).mockResolvedValue('UTC')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-02-18T10:00:00Z'))
})

/** Every chain's predicate names the session user. */
function expectOwnerScoped(): void {
  expect(state.chains.length).toBeGreaterThan(0)
  for (const chain of state.chains) expect(JSON.stringify(chain.where)).toContain(`"${USER}"`)
}

describe('getGoals', () => {
  it('returns null when signed out, before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getGoals()).toBeNull()
    expect(state.chains).toEqual([])
  })

  it('reads active goals, targets, measures and entries (oldest first), all owner-scoped', async () => {
    queue('users', [{ massUnit: 'lb', distanceUnit: 'mi' }])
    queue('goals', [GOAL])
    queue('goalTargets', [TARGET])
    queue('measures', [MEASURE])
    queue('measureEntries', [NEWER, OLDER])
    const result = await getGoals()
    expect(result).toEqual({
      today: '2027-02-18',
      prefs: { massUnit: 'lb', distanceUnit: 'mi' },
      goals: [{ ...GOAL, targets: [TARGET] }],
      measures: [{ ...MEASURE, entries: [OLDER, NEWER] }],
    })
    expectOwnerScoped()
    const goalsChain = state.chains.find((c) => c.table === 'goals')
    expect(JSON.stringify(goalsChain?.where)).toContain('"isNull":"goals.archivedAt"')
    expect(state.chains.find((c) => c.table === 'measureEntries')?.limit).toBe(MAX_ENTRIES_READ)
  })

  it('uses the default units when the user row is missing, and skips reads with no goals', async () => {
    queue('users', [])
    queue('goals', [])
    expect(await getGoals()).toEqual({
      today: '2027-02-18',
      prefs: { massUnit: 'kg', distanceUnit: 'km' },
      goals: [],
      measures: [],
    })
    expect(state.chains.map((c) => c.table).sort()).toEqual(['goals', 'users'])
  })

  it('skips the measure read for a goal with no targets', async () => {
    queue('goals', [GOAL])
    queue('goalTargets', [])
    expect((await getGoals())?.goals).toEqual([{ ...GOAL, targets: [] }])
    expect(state.chains.some((c) => c.table === 'measures')).toBe(false)
  })

  it('stamps today in the viewer zone', async () => {
    vi.mocked(getViewerTimeZone).mockResolvedValue('Pacific/Auckland')
    queue('goals', [])
    expect((await getGoals())?.today).toBe('2027-02-18')
    vi.setSystemTime(new Date('2027-02-18T12:00:00Z'))
    expect((await getGoals())?.today).toBe('2027-02-19')
  })
})

describe('getGoal', () => {
  it('returns null when signed out or for a non-uuid id, before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getGoal(GOAL_ID)).toBeNull()
    expect(await getGoal('nope')).toBeNull()
    expect(state.chains).toEqual([])
  })

  it('returns null when the goal is not the caller’s', async () => {
    queue('goals', [])
    expect(await getGoal(GOAL_ID)).toBeNull()
    expectOwnerScoped()
  })

  it('reads one goal by id AND user, archived or not', async () => {
    queue('goals', [{ ...GOAL, archivedAt: OCCURRED }])
    queue('goalTargets', [TARGET])
    queue('measures', [MEASURE])
    queue('measureEntries', [OLDER])
    const result = await getGoal(GOAL_ID)
    expect(result?.goal).toEqual({ ...GOAL, archivedAt: OCCURRED, targets: [TARGET] })
    expect(result?.measures).toEqual([{ ...MEASURE, entries: [OLDER] }])
    expectOwnerScoped()
    const where = JSON.stringify(state.chains.find((c) => c.table === 'goals')?.where)
    expect(where).toContain(GOAL_ID)
    expect(where).not.toContain('isNull')
  })
})

describe('getArchivedGoals', () => {
  it('returns null when signed out, before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getArchivedGoals()).toBeNull()
    expect(state.chains).toEqual([])
  })

  it('lists only the caller’s archived goals, id and title only, with no entry read', async () => {
    const archived = { id: GOAL_ID, title: 'Run' }
    queue('goals', [archived])
    expect(await getArchivedGoals()).toEqual([archived])
    expectOwnerScoped()
    expect(state.chains.map((c) => c.table)).toEqual(['goals'])
    expect(JSON.stringify(state.chains[0]?.where)).toContain('"isNotNull":"goals.archivedAt"')
  })
})

describe('getMeasureList', () => {
  it('returns [] when signed out', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getMeasureList()).toEqual([])
    expect(state.chains).toEqual([])
  })

  it('lists the caller’s measures only', async () => {
    queue('measures', [MEASURE])
    expect(await getMeasureList()).toEqual([MEASURE])
    expectOwnerScoped()
  })
})

describe('getUnitPrefs', () => {
  it('returns the defaults when signed out, before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getUnitPrefs()).toEqual({ massUnit: 'kg', distanceUnit: 'km' })
    expect(state.chains).toEqual([])
  })

  it('reads the caller’s own units, or the defaults with no row', async () => {
    queue('users', [{ massUnit: 'lb', distanceUnit: 'mi' }], [])
    expect(await getUnitPrefs()).toEqual({ massUnit: 'lb', distanceUnit: 'mi' })
    expect(state.chains[0]).toMatchObject({ table: 'users', where: { eq: ['users.id', USER] } })
    expect(await getUnitPrefs()).toEqual({ massUnit: 'kg', distanceUnit: 'km' })
  })
})
