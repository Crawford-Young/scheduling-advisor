import { beforeEach, describe, expect, it, vi } from 'vitest'

// A recording drizzle stand-in: every select chain resolves to the rows queued
// for its table, and each chain's predicate is kept, so the tests can see that
// the friendship check and the owner binding live in the SQL WHERE.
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
      'kind',
      'startedOn',
      'targetDate',
      'doneEventId',
      'shareLevel',
      'archivedAt',
      'createdAt',
    ]),
    goalTargets: table('goalTargets', [
      'userId',
      'goalId',
      'measureId',
      'position',
      'kind',
      'window',
      'aggregation',
      'comparator',
      'value',
      'valueHi',
      'baseline',
      'startsOn',
      'dueOn',
    ]),
    measures: table('measures', ['id', 'userId', 'dimension']),
    measureEntries: table('measureEntries', [
      'userId',
      'measureId',
      'value',
      'localDate',
      'occurredAt',
      'createdAt',
    ]),
    friendships: table('friendships', ['requesterId', 'addresseeId', 'status']),
    events: table('events', ['id', 'userId', 'status']),
  }
})
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  or: (...args: unknown[]) => ({ or: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  inArray: (col: unknown, vals: unknown) => ({ in: [col, vals] }),
  isNull: (col: unknown) => ({ isNull: col }),
  exists: (sub: unknown) => ({ exists: sub }),
  asc: (col: unknown) => col,
  desc: (col: unknown) => col,
  sql: (strings: TemplateStringsArray) => ({ sql: strings.join('?') }),
}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/queries/user-time-zone', () => ({ getStoredTimeZone: vi.fn() }))

import { auth } from '@/auth'
import { getStoredTimeZone } from '@/server/queries/user-time-zone'
import { MAX_ENTRIES_READ } from '@/lib/schemas/goals'
import { getFriendGoalPreview, getFriendGoalProgress } from './friend-goals'

const VIEWER = 'viewer-1'
const OWNER = 'owner-1'
const GOAL_ID = '33333333-3333-4333-8333-333333333333'
const MILESTONE_ID = '55555555-5555-4555-8555-555555555555'
const MEASURE_ID = '66666666-6666-4666-8666-666666666666'
const TODAY = '2027-01-20'

const RUN = {
  id: GOAL_ID,
  title: 'Run 30 km a week',
  kind: 'ongoing',
  // A Sunday: this week is the goal's first.
  startedOn: '2027-01-17',
  targetDate: null,
  doneEventCompleted: null,
}
const RACE = {
  id: MILESTONE_ID,
  title: 'Finish the 10k',
  kind: 'milestone',
  startedOn: '2027-01-03',
  targetDate: '2027-03-01',
  doneEventCompleted: true,
}
/** A weekly total of at least 30 km, judged on whole weeks. */
const WEEKLY = {
  goalId: GOAL_ID,
  measureId: MEASURE_ID,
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
/** The race's own target, met only by the done event here (the latest run is 12 of 15). */
const DISTANCE = {
  ...WEEKLY,
  goalId: MILESTONE_ID,
  kind: 'reach',
  window: 'entry',
  aggregation: 'latest',
  comparator: 'gte',
  value: 15,
}
const entry = (localDate: string, value: number): Record<string, unknown> => ({
  value,
  localDate,
  occurredAt: new Date(`${localDate}T12:00:00Z`),
  createdAt: new Date(`${localDate}T12:00:00Z`),
})

/** The rows one shared ongoing goal and one achieved milestone read. */
function queueSharedGoals(): void {
  state.rows.set('goals', [[RUN, RACE]])
  state.rows.set('goalTargets', [[WEEKLY, DISTANCE]])
  state.rows.set('measures', [[{ id: MEASURE_ID, dimension: 'distance' }]])
  // Newest first, as the query orders them.
  state.rows.set('measureEntries', [[entry('2027-01-19', 12), entry('2027-01-18', 9)]])
}

function chainOf(table: string): { where: unknown; limit?: number } {
  const chain = state.chains.find((c) => c.table === table)
  if (chain === undefined) throw new Error(`no ${table} query`)
  return chain
}

const sharedActiveGoalsOf = (userId: string): unknown[] => [
  { eq: ['goals.userId', userId] },
  { eq: ['goals.shareLevel', 'progress'] },
  { isNull: 'goals.archivedAt' },
]

beforeEach(() => {
  state.rows.clear()
  state.chains.length = 0
  vi.mocked(auth).mockResolvedValue({ user: { id: VIEWER } } as never)
  vi.mocked(getStoredTimeZone).mockResolvedValue('UTC')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(`${TODAY}T15:00:00Z`))
})

describe('getFriendGoalProgress', () => {
  it('returns exactly four fields per shared goal', async () => {
    queueSharedGoals()
    const goals = await getFriendGoalProgress(OWNER)
    expect(goals.map((goal) => Object.keys(goal))).toMatchInlineSnapshot(`
      [
        [
          "title",
          "status",
          "progressPercent",
          "targetDate",
        ],
        [
          "title",
          "status",
          "progressPercent",
          "targetDate",
        ],
      ]
    `)
  })

  it('derives the status word and progress from the targets, and a met milestone as Achieved', async () => {
    queueSharedGoals()
    expect(await getFriendGoalProgress(OWNER)).toEqual([
      // This week (from Sunday Jan 17): 21 of 30 km.
      { title: 'Run 30 km a week', status: 'On track', progressPercent: 70, targetDate: null },
      // Its target is not met, but the completed done event achieves it.
      {
        title: 'Finish the 10k',
        status: 'Achieved',
        progressPercent: 100,
        targetDate: '2027-03-01',
      },
    ])
  })

  it("judges the goal on the owner's own date, for a friend and in the preview", async () => {
    // 11:00 UTC on Jan 20 is already Jan 21 at UTC+14; the owner's newest run is dated there.
    vi.setSystemTime(new Date(`${TODAY}T11:00:00Z`))
    vi.mocked(getStoredTimeZone).mockResolvedValue('Pacific/Kiritimati')
    const ownDay = (): void => {
      queueSharedGoals()
      state.rows.set('measureEntries', [[entry('2027-01-21', 12), entry('2027-01-18', 9)]])
    }
    ownDay()
    const [seen] = await getFriendGoalProgress(OWNER)
    expect(seen).toMatchObject({ progressPercent: 70 })
    expect(getStoredTimeZone).toHaveBeenLastCalledWith(OWNER)

    ownDay()
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
    expect(await getFriendGoalPreview()).toContainEqual(seen)
    expect(getStoredTimeZone).toHaveBeenLastCalledWith(OWNER)
  })

  it('reads a stored zone that names none as UTC', async () => {
    vi.mocked(getStoredTimeZone).mockResolvedValue('Not/AZone')
    queueSharedGoals()
    const [seen] = await getFriendGoalProgress(OWNER)
    expect(seen).toMatchObject({ progressPercent: 70 })
  })

  it('binds the friendship check, the owner, the share level and the active state into the WHERE', async () => {
    queueSharedGoals()
    await getFriendGoalProgress(OWNER)
    const { where } = chainOf('goals') as { where: { and: unknown[] } }
    expect(where.and.slice(0, 3)).toEqual(sharedActiveGoalsOf(OWNER))
    expect(where.and).toHaveLength(4)
    expect(where.and[3]).toHaveProperty('exists')
    // The EXISTS subquery: an ACCEPTED row between the session viewer and the goal's owner, either way.
    expect(chainOf('friendships').where).toEqual({
      and: [
        { eq: ['friendships.status', 'accepted'] },
        {
          or: [
            {
              and: [
                { eq: ['friendships.requesterId', VIEWER] },
                { eq: ['friendships.addresseeId', 'goals.userId'] },
              ],
            },
            {
              and: [
                { eq: ['friendships.requesterId', 'goals.userId'] },
                { eq: ['friendships.addresseeId', VIEWER] },
              ],
            },
          ],
        },
      ],
    })
  })

  it('binds every follow-up read to the owner and the goals the first read returned', async () => {
    queueSharedGoals()
    await getFriendGoalProgress(OWNER)
    expect(chainOf('goalTargets').where).toEqual({
      and: [
        { eq: ['goalTargets.userId', OWNER] },
        { in: ['goalTargets.goalId', [GOAL_ID, MILESTONE_ID]] },
      ],
    })
    expect(chainOf('measures').where).toEqual({
      and: [{ eq: ['measures.userId', OWNER] }, { in: ['measures.id', [MEASURE_ID]] }],
    })
    expect(chainOf('measureEntries')).toEqual({
      table: 'measureEntries',
      where: {
        and: [
          { eq: ['measureEntries.userId', OWNER] },
          { eq: ['measureEntries.measureId', MEASURE_ID] },
        ],
      },
      limit: MAX_ENTRIES_READ,
    })
  })

  it('reads nothing more when no goal comes back (a stranger, or nothing shared)', async () => {
    expect(await getFriendGoalProgress(OWNER)).toEqual([])
    expect(state.chains.map((c) => c.table)).toEqual(['friendships', 'events', 'goals'])
  })

  it("binds the done-bit's event to the goal's owner as well as to done_event_id", async () => {
    await getFriendGoalProgress(OWNER)
    expect(chainOf('events').where).toEqual({
      and: [{ eq: ['events.id', 'goals.doneEventId'] }, { eq: ['events.userId', 'goals.userId'] }],
    })
  })

  it('skips the measure reads for goals with no targets', async () => {
    state.rows.set('goals', [[RACE]])
    expect(await getFriendGoalProgress(OWNER)).toEqual([
      {
        title: 'Finish the 10k',
        status: 'No data yet',
        progressPercent: null,
        targetDate: '2027-03-01',
      },
    ])
    expect(state.chains.map((c) => c.table)).toEqual([
      'friendships',
      'events',
      'goals',
      'goalTargets',
    ])
  })

  it('reads a limit under its cap as On track, past its pace, and a goal of limits with no percent (#238)', async () => {
    // A running total of at most 30 km by Feb 28: 21 km by Jan 20 is over the pace, under the cap.
    const cap = {
      ...WEEKLY,
      kind: 'reach',
      window: 'entry',
      comparator: 'lte',
      dueOn: '2027-02-28',
    }
    state.rows.set('goals', [[RUN]])
    state.rows.set('goalTargets', [[cap]])
    state.rows.set('measures', [[{ id: MEASURE_ID, dimension: 'distance' }]])
    state.rows.set('measureEntries', [[entry('2027-01-19', 12), entry('2027-01-18', 9)]])
    expect(await getFriendGoalProgress(OWNER)).toEqual([
      { title: 'Run 30 km a week', status: 'On track', progressPercent: null, targetDate: null },
    ])
  })

  it('reads a weekly at-most total by this week alone, as the owner page does (#238)', async () => {
    // The goal's first week: no week has closed, so only this week's use can judge it.
    const cap = { ...WEEKLY, kind: 'reach', comparator: 'lte' }
    const read = async (km: number): Promise<string | undefined> => {
      state.rows.set('goals', [[RUN]])
      state.rows.set('goalTargets', [[cap]])
      state.rows.set('measures', [[{ id: MEASURE_ID, dimension: 'distance' }]])
      state.rows.set('measureEntries', [[entry('2027-01-18', km)]])
      return (await getFriendGoalProgress(OWNER))[0]?.status
    }
    expect(await read(9)).toBe('On track')
    expect(await read(35)).toBe('Missed')
  })

  it('reads a target whose measure is gone as one with no entries, as the owner page does', async () => {
    state.rows.set('goals', [[RUN]])
    state.rows.set('goalTargets', [[WEEKLY]])
    // Midweek with nothing logged: behind the weekly pace.
    expect(await getFriendGoalProgress(OWNER)).toEqual([
      { title: 'Run 30 km a week', status: 'Behind', progressPercent: 0, targetDate: null },
    ])
  })

  it('returns nothing and queries nothing for a signed-out viewer or the owner', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getFriendGoalProgress(OWNER)).toEqual([])
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: OWNER } } as never)
    expect(await getFriendGoalProgress(OWNER)).toEqual([])
    expect(state.chains).toEqual([])
  })
})

describe('getFriendGoalPreview', () => {
  it("reads the session user's own shared active goals, with no friendship involved", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
    queueSharedGoals()
    const goals = await getFriendGoalPreview()
    expect(goals).toHaveLength(2)
    expect(goals[0]).toEqual({
      title: 'Run 30 km a week',
      status: 'On track',
      progressPercent: 70,
      targetDate: null,
    })
    expect(chainOf('goals').where).toEqual({ and: sharedActiveGoalsOf(OWNER) })
    expect(state.chains.some((c) => c.table === 'friendships')).toBe(false)
  })

  it('returns nothing for a signed-out caller', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getFriendGoalPreview()).toEqual([])
    expect(state.chains).toEqual([])
  })
})
