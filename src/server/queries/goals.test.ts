import { beforeEach, describe, expect, it, vi } from 'vitest'

// A recording drizzle stand-in: every select chain resolves to the rows queued
// for its table, and each chain's predicate is kept for the owner assertions.
const state = vi.hoisted(() => ({
  rows: new Map<string, unknown[][]>(),
  chains: [] as {
    table: string
    columns: unknown
    where: unknown
    joins: unknown[]
    limit?: number
    orderBy?: unknown[]
  }[],
}))

vi.mock('@/db', () => ({
  db: {
    select: (columns?: unknown) => ({
      from: (table: { _: string }) => {
        const chain: {
          table: string
          columns: unknown
          where: unknown
          joins: unknown[]
          limit?: number
          orderBy?: unknown[]
        } = {
          table: table._,
          columns,
          where: undefined,
          joins: [],
        }
        state.chains.push(chain)
        const queue = state.rows.get(table._) ?? []
        const builder = {
          innerJoin: (joined: { _: string }, on: unknown) => (
            chain.joins.push({ table: joined._, on }),
            builder
          ),
          leftJoin: (joined: { _: string }, on: unknown) => (
            chain.joins.push({ table: joined._, on, left: true }),
            builder
          ),
          where: (where: unknown) => ((chain.where = where), builder),
          orderBy: (...order: unknown[]) => ((chain.orderBy = order), builder),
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
      'kind',
      'doneEventId',
      'shareLevel',
    ]),
    goalTargets: table('goalTargets', ['userId', 'goalId', 'position']),
    measures: table('measures', ['id', 'userId', 'name', 'dimension', 'freeUnit']),
    measureEntries: table('measureEntries', [
      'userId',
      'measureId',
      'localDate',
      'occurredAt',
      'createdAt',
      'value',
      'checkInId',
    ]),
    checkIns: table('checkIns', ['id', 'userId', 'eventId']),
    users: table('users', ['id', 'massUnit', 'distanceUnit']),
    goalSeriesLinks: table('goalSeriesLinks', ['goalId', 'userId', 'seriesId', 'promptMeasureId']),
    eventSeries: table('eventSeries', ['id', 'userId', 'title', 'mergedIntoId']),
    events: table('events', [
      'id',
      'userId',
      'seriesId',
      'title',
      'startAt',
      'endAt',
      'allDay',
      'status',
    ]),
  }
})
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  inArray: (col: unknown, vals: unknown) => ({ in: [col, vals] }),
  isNull: (col: unknown) => ({ isNull: col }),
  isNotNull: (col: unknown) => ({ isNotNull: col }),
  gte: (col: unknown, val: unknown) => ({ gte: [col, val] }),
  asc: (col: unknown) => col,
  desc: (col: unknown) => col,
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ sql: [...strings], values }),
}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
// The predicate itself runs on Postgres in tests/integration/measure-delete.pg.test.ts.
vi.mock('@/server/goal-writes', () => ({ unusedMeasure: () => 'unused' }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))

import { auth } from '@/auth'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { MAX_ENTRIES_READ } from '@/lib/schemas/goals'
import {
  getArchivedGoals,
  getCheckInMeasures,
  getDoneEventOptions,
  getEventGoalLabels,
  getGoal,
  getGoalLabelsBySeries,
  getGoals,
  getLinkableSeries,
  getMeasureList,
  getUnusedMeasures,
  getUnitPrefs,
} from './goals'

const USER = 'user-1'
const GOAL_ID = '33333333-3333-4333-8333-333333333333'
const GOAL = {
  id: GOAL_ID,
  title: 'Run',
  startedOn: '2027-01-03',
  targetDate: null,
  archivedAt: null,
  kind: 'ongoing',
  doneEventId: null,
  shareLevel: 'private',
}
/** What the query returns for GOAL: the done event resolved, its raw id dropped. */
const OWNED = {
  id: GOAL_ID,
  title: 'Run',
  startedOn: '2027-01-03',
  targetDate: null,
  archivedAt: null,
  kind: 'ongoing',
  shareLevel: 'private',
  doneEvent: null,
}
const EVENT_ID = '44444444-4444-4444-8444-444444444444'
const RACE_AT = new Date('2027-04-04T08:00:00Z')
const MILESTONE = { ...GOAL, kind: 'milestone', targetDate: '2027-04-04', doneEventId: EVENT_ID }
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

/** Every chain's predicate, and every join's, names the session user. */
function expectOwnerScoped(): void {
  expect(state.chains.length).toBeGreaterThan(0)
  for (const chain of state.chains) {
    expect(JSON.stringify(chain.where)).toContain(`"${USER}"`)
    for (const join of chain.joins) expect(JSON.stringify(join)).toContain(`"${USER}"`)
  }
}

const OWNER_LINK = {
  seriesId: 's-1',
  promptMeasureId: 'm-1',
  promptMeasureName: 'Distance',
  title: 'Run',
}
const LINK = { goalId: GOAL_ID, ...OWNER_LINK }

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
    queue('goalSeriesLinks', [LINK])
    queue('measures', [MEASURE])
    queue('measureEntries', [NEWER, OLDER])
    const result = await getGoals()
    expect(result).toEqual({
      today: '2027-02-18',
      prefs: { massUnit: 'lb', distanceUnit: 'mi' },
      goals: [{ ...OWNED, targets: [TARGET], links: [OWNER_LINK] }],
      measures: [{ ...MEASURE, entries: [OLDER, NEWER] }],
    })
    expectOwnerScoped()
    const links = state.chains.find((c) => c.table === 'goalSeriesLinks')
    expect(links?.joins).toEqual([
      {
        table: 'eventSeries',
        // A series merged into another is listed only as that one (cybond-specs#57).
        on: {
          and: [
            { eq: ['eventSeries.id', 'goalSeriesLinks.seriesId'] },
            { eq: ['eventSeries.userId', USER] },
            { isNull: 'eventSeries.mergedIntoId' },
          ],
        },
      },
      // The prompt measure's name, which may have left the goal's targets: owner-bound too.
      {
        table: 'measures',
        on: {
          and: [
            { eq: ['measures.id', 'goalSeriesLinks.promptMeasureId'] },
            { eq: ['measures.userId', USER] },
          ],
        },
        left: true,
      },
    ])
    expect(links?.columns).toMatchObject({ promptMeasureName: 'measures.name' })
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
    expect((await getGoals())?.goals).toEqual([{ ...OWNED, targets: [], links: [] }])
    expect(state.chains.some((c) => c.table === 'measures')).toBe(false)
  })

  it('reads no event when no goal has a done event', async () => {
    queue('goals', [GOAL])
    await getGoals()
    expect(state.chains.some((c) => c.table === 'events')).toBe(false)
  })

  it('reads a milestone’s kind, target date and its done event’s completion, owner-scoped', async () => {
    const other = { ...MILESTONE, id: 'g-2', doneEventId: 'e-other' }
    queue('goals', [MILESTONE, other, GOAL])
    queue('events', [
      {
        id: EVENT_ID,
        title: 'Marathon',
        startAt: RACE_AT,
        endAt: null,
        allDay: true,
        status: 'completed',
      },
      { id: 'e-other', title: '10K', startAt: null, status: 'pending' },
    ])
    const result = await getGoals()
    expect(result?.goals.map((g) => [g.kind, g.targetDate, g.doneEvent])).toEqual([
      [
        'milestone',
        '2027-04-04',
        {
          id: EVENT_ID,
          title: 'Marathon',
          startAt: RACE_AT,
          endAt: null,
          allDay: true,
          completed: true,
        },
      ],
      ['milestone', '2027-04-04', { id: 'e-other', title: '10K', startAt: null, completed: false }],
      ['ongoing', null, null],
    ])
    expect(result?.goals[0]).not.toHaveProperty('doneEventId')
    expect(state.chains.find((c) => c.table === 'events')?.where).toEqual({
      and: [{ eq: ['events.userId', USER] }, { in: ['events.id', [EVENT_ID, 'e-other']] }],
    })
    expectOwnerScoped()
  })

  it('reads a done event that is not the caller’s own as none', async () => {
    // The user-bound event read returns no row for an id owned by someone else.
    queue('goals', [MILESTONE])
    queue('events', [])
    expect((await getGoals())?.goals[0]?.doneEvent).toBeNull()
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
    expect(result?.goal).toEqual({ ...OWNED, archivedAt: OCCURRED, targets: [TARGET], links: [] })
    expect(result?.measures).toEqual([{ ...MEASURE, entries: [OLDER] }])
    expectOwnerScoped()
    const where = JSON.stringify(state.chains.find((c) => c.table === 'goals')?.where)
    expect(where).toContain(GOAL_ID)
    expect(where).not.toContain('isNull')
  })

  it('reads what friends see of the goal (its share level) for the owner', async () => {
    queue('goals', [{ ...GOAL, shareLevel: 'progress' }])
    const result = await getGoal(GOAL_ID)
    expect(result?.goal.shareLevel).toBe('progress')
    const goalsChain = state.chains.find((c) => c.table === 'goals')
    expect(goalsChain?.columns).toMatchObject({ shareLevel: 'goals.shareLevel' })
  })
})

describe('getGoalLabelsBySeries', () => {
  it('returns {} when signed out, before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getGoalLabelsBySeries()).toEqual({})
    expect(state.chains).toEqual([])
  })

  it('groups the caller’s active linked goals by series', async () => {
    queue('goalSeriesLinks', [
      { seriesId: 's-1', id: 'g-1', title: 'Marathon' },
      { seriesId: 's-2', id: 'g-1', title: 'Marathon' },
      { seriesId: 's-1', id: 'g-2', title: 'Weight' },
    ])
    expect(await getGoalLabelsBySeries()).toEqual({
      's-1': [
        { id: 'g-1', title: 'Marathon' },
        { id: 'g-2', title: 'Weight' },
      ],
      's-2': [{ id: 'g-1', title: 'Marathon' }],
    })
    expectOwnerScoped()
    const [chain] = state.chains
    expect(chain?.joins).toEqual([
      {
        table: 'goals',
        on: {
          and: [{ eq: ['goals.id', 'goalSeriesLinks.goalId'] }, { eq: ['goals.userId', USER] }],
        },
      },
    ])
    expect(JSON.stringify(chain?.where)).toContain('"isNull":"goals.archivedAt"')
  })
})

describe('getEventGoalLabels', () => {
  const EVENT_ID = '55555555-5555-4555-8555-555555555555'

  it('returns [] when signed out or for a non-uuid id, before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getEventGoalLabels(EVENT_ID)).toEqual([])
    expect(await getEventGoalLabels('nope')).toEqual([])
    expect(state.chains).toEqual([])
  })

  it('reads the active goals the event’s series is linked to, all owner-scoped', async () => {
    const labels = [{ id: 'g-1', title: 'Marathon' }]
    queue('events', labels)
    expect(await getEventGoalLabels(EVENT_ID)).toEqual(labels)
    expectOwnerScoped()
    const [chain] = state.chains
    expect(chain?.joins.map((j) => (j as { table: string }).table)).toEqual([
      'goalSeriesLinks',
      'goals',
    ])
    const where = JSON.stringify(chain?.where)
    expect(where).toContain(EVENT_ID)
    expect(where).toContain('"isNull":"goals.archivedAt"')
  })
})

describe('getLinkableSeries', () => {
  it('returns [] when signed out', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getLinkableSeries()).toEqual([])
    expect(state.chains).toEqual([])
  })

  it('lists the caller’s series, id and title only, never one merged into another', async () => {
    const series = [{ id: 's-1', title: 'Run' }]
    queue('eventSeries', series)
    expect(await getLinkableSeries()).toEqual(series)
    expect(state.chains[0]).toMatchObject({
      table: 'eventSeries',
      where: {
        and: [{ eq: ['eventSeries.userId', USER] }, { isNull: 'eventSeries.mergedIntoId' }],
      },
    })
  })
})

describe('getDoneEventOptions', () => {
  it('returns [] when signed out, before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getDoneEventOptions('2027-04-11')).toEqual([])
    expect(state.chains).toEqual([])
  })

  it('reads the events nearest the target date first, so a late race is never cut off', async () => {
    const race = { id: 'ev-1', title: 'Marathon', startAt: new Date('2027-04-11T06:00:00Z') }
    queue('events', [race])
    await getDoneEventOptions('2027-04-11')
    // Nearest the target day's midday (UTC) first, then soonest; the cap keeps those.
    expect(state.chains[0]?.orderBy).toEqual([
      {
        sql: ['abs(extract(epoch from (', ' - ', '::timestamptz)))'],
        values: ['events.startAt', '2027-04-11T12:00:00.000Z'],
      },
      'events.startAt',
    ])
  })

  it('shows the events it read soonest first', async () => {
    const at = (iso: string, id: string): object => ({ id, title: id, startAt: new Date(iso) })
    // The read's own order: nearest the target first.
    queue('events', [
      at('2027-04-11T06:00:00Z', 'race'),
      at('2027-04-12T06:00:00Z', 'after'),
      at('2027-04-09T06:00:00Z', 'before'),
    ])
    const options = await getDoneEventOptions('2027-04-11')
    expect(options.map((o) => o.id)).toEqual(['before', 'race', 'after'])
  })

  it('lists only the caller’s own upcoming one-off events, capped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-03-01T15:30:00Z'))
    const race = { id: 'ev-1', title: 'Marathon', startAt: new Date('2027-04-11T06:00:00Z') }
    queue('events', [race])
    expect(await getDoneEventOptions('2027-04-11')).toEqual([race])
    expect(state.chains[0]).toMatchObject({
      table: 'events',
      limit: 50,
      where: {
        and: [
          { eq: ['events.userId', USER] },
          { isNull: 'events.seriesId' },
          // From a day back, so an all-day event today is still offered in any zone.
          { gte: ['events.startAt', new Date('2027-02-28T15:30:00Z')] },
        ],
      },
    })
    vi.useRealTimers()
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

describe('getUnusedMeasures', () => {
  it('returns [] when signed out', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getUnusedMeasures()).toEqual([])
    expect(state.chains).toEqual([])
  })

  it('lists the caller’s own unused measures by name', async () => {
    queue('measures', [MEASURE])
    expect(await getUnusedMeasures()).toEqual([MEASURE])
    expect(state.chains[0]).toMatchObject({
      table: 'measures',
      where: { and: [{ eq: ['measures.userId', USER] }, 'unused'] },
      orderBy: ['measures.name'],
    })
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

describe('getCheckInMeasures', () => {
  const EVENT_ID = '55555555-5555-4555-8555-555555555555'
  const OTHER_EVENT = '66666666-6666-4666-8666-666666666666'
  const RUN = { id: 'm-1', name: 'Run distance', dimension: 'distance', freeUnit: null }
  const PAGES = { id: 'm-2', name: 'Pages read', dimension: 'free', freeUnit: 'pages' }
  const NONE = { prefs: { massUnit: 'kg', distanceUnit: 'km' }, byEvent: {} }

  it('returns nothing when signed out or for no valid id, before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getCheckInMeasures([EVENT_ID])).toEqual(NONE)
    expect(await getCheckInMeasures(['nope'])).toEqual(NONE)
    expect(await getCheckInMeasures([])).toEqual(NONE)
    expect(state.chains).toEqual([])
  })

  it('skips the value and unit reads when no event’s series asks for a measure', async () => {
    queue('events', [])
    expect(await getCheckInMeasures([EVENT_ID])).toEqual(NONE)
    expect(state.chains.map((c) => c.table)).toEqual(['events'])
  })

  it('lists each event’s prompt measures once, with its check-in’s saved value', async () => {
    queue('events', [
      { eventId: EVENT_ID, ...PAGES },
      { eventId: EVENT_ID, ...RUN },
      // Two goals ask the same series for one measure: it is asked once.
      { eventId: EVENT_ID, ...RUN },
      { eventId: OTHER_EVENT, ...RUN },
    ])
    queue('measureEntries', [{ eventId: EVENT_ID, measureId: 'm-1', value: 8 }])
    queue('users', [{ massUnit: 'lb', distanceUnit: 'mi' }])
    expect(await getCheckInMeasures([EVENT_ID, OTHER_EVENT, 'nope'])).toEqual({
      prefs: { massUnit: 'lb', distanceUnit: 'mi' },
      byEvent: {
        [EVENT_ID]: [
          { ...PAGES, saved: null },
          { ...RUN, saved: 8 },
        ],
        [OTHER_EVENT]: [{ ...RUN, saved: null }],
      },
    })
    expectOwnerScoped()
  })

  it('asks through active goals linked to each event’s series, its measure the caller’s', async () => {
    queue('events', [{ eventId: EVENT_ID, ...RUN }])
    await getCheckInMeasures([EVENT_ID])
    const [prompts] = state.chains
    const saved = state.chains.find((c) => c.table === 'measureEntries')
    expect(prompts?.joins.map((j) => (j as { table: string }).table)).toEqual([
      'goalSeriesLinks',
      'goals',
      'measures',
    ])
    const where = JSON.stringify(prompts?.where)
    expect(where).toContain(`"in":["events.id",["${EVENT_ID}"]]`)
    expect(where).toContain('"isNull":"goals.archivedAt"')
    const joins = JSON.stringify(prompts?.joins)
    expect(joins).toContain('"eq":["goalSeriesLinks.seriesId","events.seriesId"]')
    expect(joins).toContain('"eq":["measures.id","goalSeriesLinks.promptMeasureId"]')
    expect(saved?.table).toBe('measureEntries')
    expect(JSON.stringify(saved?.joins)).toContain(
      '"eq":["checkIns.id","measureEntries.checkInId"]',
    )
    expect(JSON.stringify(saved?.where)).toContain(`"in":["checkIns.eventId",["${EVENT_ID}"]]`)
  })
})
