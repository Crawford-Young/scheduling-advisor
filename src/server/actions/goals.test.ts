import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  selectRows: [] as unknown[][],
  selectWhere: vi.fn(),
  count: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  returning: vi.fn(),
  deleteWhere: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))
vi.mock('@/server/goal-writes', () => ({
  writeNewGoal: vi.fn(),
  writeGoalEdit: vi.fn(),
  resolveKeyedMeasures: vi.fn(),
  KeyedMeasureNameTaken: class extends Error {
    constructor(readonly measureName: string) {
      super('taken')
    }
  },
}))
vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (where: unknown) => {
          m.selectWhere(where)
          const rows = m.selectRows.shift() ?? []
          return {
            limit: () => Promise.resolve(rows),
            then: (r: (x: unknown) => unknown) => r(rows),
          }
        },
      }),
    }),
    $count: m.count,
    update: () => ({
      set: (set: unknown) => {
        m.updateSet(set)
        return {
          where: (where: unknown) => {
            m.updateWhere(where)
            return { returning: m.returning }
          },
        }
      },
    }),
    delete: () => ({
      where: (where: unknown) => {
        m.deleteWhere(where)
        return { returning: m.returning }
      },
    }),
  },
}))
vi.mock('@/db/schema', () => ({
  goals: {
    id: 'goals.id',
    userId: 'goals.userId',
    archivedAt: 'goals.archivedAt',
    kind: 'goals.kind',
    startedOn: 'goals.startedOn',
    targetDate: 'goals.targetDate',
    shareLevel: 'goals.shareLevel',
  },
  goalTargets: {
    id: 'goalTargets.id',
    goalId: 'goalTargets.goalId',
    userId: 'goalTargets.userId',
    measureId: 'goalTargets.measureId',
    baseline: 'goalTargets.baseline',
    startsOn: 'goalTargets.startsOn',
  },
  measures: { id: 'measures.id', userId: 'measures.userId' },
  events: { id: 'events.id', userId: 'events.userId', seriesId: 'events.seriesId' },
}))
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  inArray: (col: unknown, vals: unknown) => ({ in: [col, vals] }),
  isNull: (col: unknown) => ({ isNull: col }),
  not: (condition: unknown) => ({ not: condition }),
  sql: () => 'sql',
}))

import { auth } from '@/auth'
import { db } from '@/db'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { getViewerTimeZone } from '@/server/viewer-zone'
import {
  KeyedMeasureNameTaken,
  writeGoalEdit,
  resolveKeyedMeasures,
  writeNewGoal,
} from '@/server/goal-writes'
import {
  GOAL_SAVE_FAILED,
  MAX_ACTIVE_GOALS,
  MAX_BACKFILL_DAYS,
  MAX_MEASURES,
} from '@/lib/schemas/goals'
import {
  archiveGoal,
  createGoal,
  deleteGoal,
  setGoalDoneEvent,
  setGoalShareLevel,
  saveGoalChanges,
} from './goals'

const USER = 'user-1'
const NOW = new Date('2026-12-08T03:00:00Z')
const TODAY = '2026-12-07' // New York
const MEASURE_ID = '11111111-1111-4111-8111-111111111111'
const EXISTING_ID = '22222222-2222-4222-8222-222222222222'
const GOAL_ID = '33333333-3333-4333-8333-333333333333'
const EVENT_ID = '44444444-4444-4444-8444-444444444444'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const TAKEN_IN_ANOTHER_DIMENSION =
  'You already have a measure called “Run Distance” that measures something else. ' +
  'On that target, choose “New measure” and give it another name.'

const WEEKLY = {
  measureId: MEASURE_ID,
  label: 'Weekly running distance',
  kind: 'above',
  window: 'week',
  aggregation: 'sum',
  value: 30,
} as const
const INPUT = {
  title: 'Run every week',
  measures: [{ id: MEASURE_ID, name: 'Run distance', dimension: 'distance' }],
  targets: [WEEKLY],
}
const TARGET_ROW = {
  ...WEEKLY,
  comparator: null,
  valueHi: null,
  baseline: null,
  startsOn: null,
  dueOn: null,
}

const NEW_MEASURE_ROW = {
  id: MEASURE_ID,
  name: 'Run distance',
  dimension: 'distance',
  freeUnit: null,
  key: null,
}
const CHECKPOINT = {
  measureId: MEASURE_ID,
  label: 'A 10 km run',
  kind: 'checkpoint',
  window: 'entry',
  aggregation: 'max',
  comparator: 'gte',
  value: 10,
  dueOn: '2027-01-31',
} as const
const MILESTONE = {
  ...INPUT,
  kind: 'milestone',
  targetDate: '2027-04-04',
  templateKeys: ['marathon'],
  measures: [{ ...INPUT.measures[0], key: 'run_distance' }],
  targets: [WEEKLY, CHECKPOINT],
}

beforeEach(() => {
  vi.clearAllMocks()
  m.selectRows = []
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  vi.mocked(getViewerTimeZone).mockResolvedValue('America/New_York')
  m.count.mockResolvedValue(0)
  m.returning.mockResolvedValue([{ id: GOAL_ID }])
  vi.mocked(writeNewGoal).mockResolvedValue(undefined)
  vi.mocked(writeGoalEdit).mockResolvedValue(true)
  vi.mocked(resolveKeyedMeasures).mockImplementation((_db, _userId, rows) => Promise.resolve(rows))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('createGoal', () => {
  it('refuses a signed-out caller before any read or write', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await createGoal(INPUT)).toEqual({ error: 'Unauthorized' })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(writeNewGoal).not.toHaveBeenCalled()
  })

  it('refuses when rate limited, and fails open when the limiter is down', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await createGoal(INPUT)).toEqual({ error: 'Too many requests' })
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    expect(await createGoal(INPUT)).toHaveProperty('data')
  })

  it('rejects a userId key (strict) without writing', async () => {
    expect(await createGoal({ ...INPUT, userId: 'someone-else' })).toHaveProperty('error')
    expect(writeNewGoal).not.toHaveBeenCalled()
  })

  it('writes the goal for the SESSION user with today from the tz cookie, in one batch', async () => {
    const result = await createGoal(INPUT)
    expect(writeNewGoal).toHaveBeenCalledTimes(1)
    const [passedDb, plan] = vi.mocked(writeNewGoal).mock.calls[0]!
    expect(passedDb).toBe(db)
    expect(plan).toEqual({
      userId: USER,
      goalId: expect.stringMatching(UUID),
      title: 'Run every week',
      kind: 'ongoing',
      startedOn: TODAY,
      targetDate: null,
      templateKeys: [],
      measures: [NEW_MEASURE_ROW],
      targets: [TARGET_ROW],
      now: NOW,
    })
    // A measure this save created keeps the id the client sent.
    expect(result).toEqual({
      data: { id: plan.goalId, measureIds: { [MEASURE_ID]: MEASURE_ID } },
    })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
    // The active-goal count binds the session user.
    expect(JSON.stringify(m.count.mock.calls[0])).toContain(USER)
  })

  it('refuses at MAX_ACTIVE_GOALS active goals', async () => {
    m.count.mockResolvedValueOnce(MAX_ACTIVE_GOALS)
    expect(await createGoal(INPUT)).toEqual({
      error: `You can have ${MAX_ACTIVE_GOALS} active goals`,
    })
    expect(writeNewGoal).not.toHaveBeenCalled()
  })

  it('refuses new measures past MAX_MEASURES', async () => {
    m.count.mockResolvedValueOnce(0).mockResolvedValueOnce(MAX_MEASURES)
    expect(await createGoal(INPUT)).toEqual({ error: `You can have ${MAX_MEASURES} measures` })
  })

  it('checks an existing measure is the caller’s own before writing', async () => {
    const input = { title: 'Run', targets: [{ ...WEEKLY, measureId: EXISTING_ID }] }
    m.selectRows = [[]]
    expect(await createGoal(input)).toEqual({ error: 'Measure not found' })
    expect(writeNewGoal).not.toHaveBeenCalled()
    expect(m.selectWhere).toHaveBeenCalledWith({
      and: [{ eq: ['measures.userId', USER] }, { in: ['measures.id', [EXISTING_ID]] }],
    })
    m.selectRows = [[{ id: EXISTING_ID }]]
    expect(await createGoal(input)).toHaveProperty('data')
  })

  it('refuses a target starting further back than the backfill window, from today in the zone', async () => {
    // Today is 2026-12-07 in New York: 365 days back is 2025-12-07.
    const at = (startsOn: string): typeof INPUT => ({
      ...INPUT,
      targets: [{ ...WEEKLY, startsOn }] as unknown as (typeof INPUT)['targets'],
    })
    expect(await createGoal(at('2025-12-06'))).toEqual({
      error: `A target can start at most ${MAX_BACKFILL_DAYS} days before today`,
    })
    expect(writeNewGoal).not.toHaveBeenCalled()
    expect(await createGoal(at('2025-12-07'))).toHaveProperty('data')
  })

  it('writes a milestone with its target date, checkpoints, template keys and measure key', async () => {
    expect(await createGoal(MILESTONE)).toHaveProperty('data')
    const [, plan] = vi.mocked(writeNewGoal).mock.calls[0]!
    expect(plan).toMatchObject({
      userId: USER,
      kind: 'milestone',
      startedOn: TODAY,
      targetDate: '2027-04-04',
      templateKeys: ['marathon'],
      measures: [{ ...NEW_MEASURE_ROW, key: 'run_distance' }],
    })
    expect(plan.targets[1]).toMatchObject({ kind: 'checkpoint', dueOn: '2027-01-31' })
  })

  it('refuses a milestone dated today or earlier, from today in the zone', async () => {
    // Today is 2026-12-07 in New York (2026-12-08 in UTC).
    expect(await createGoal({ ...MILESTONE, targetDate: TODAY })).toEqual({
      error: 'The target date must be after the goal starts',
    })
    expect(writeNewGoal).not.toHaveBeenCalled()
    const dayAfter = { ...MILESTONE, targets: [WEEKLY, { ...CHECKPOINT, dueOn: '2026-12-08' }] }
    expect(await createGoal({ ...dayAfter, targetDate: '2026-12-08' })).toHaveProperty('data')
  })

  it('refuses a checkpoint before today or after the target date, writing nothing', async () => {
    const dated = (dueOn: string): unknown => ({
      ...MILESTONE,
      targets: [WEEKLY, { ...CHECKPOINT, dueOn }],
    })
    expect(await createGoal(dated('2026-12-06'))).toEqual({
      error: 'A checkpoint cannot be before the goal starts',
    })
    expect(await createGoal(dated('2027-04-05'))).toEqual({
      error: 'A checkpoint cannot be after the target date',
    })
    expect(writeNewGoal).not.toHaveBeenCalled()
    // The goal's first and last day are both inside it.
    expect(await createGoal(dated(TODAY))).toHaveProperty('data')
    expect(await createGoal(dated('2027-04-04'))).toHaveProperty('data')
  })

  it('resolves keyed measures for the SESSION user, then writes and caps what is left', async () => {
    vi.mocked(resolveKeyedMeasures).mockResolvedValueOnce({
      measures: [],
      targets: [{ ...TARGET_ROW, measureId: EXISTING_ID }],
    })
    m.selectRows = [[{ id: EXISTING_ID }]]
    // The reused measure is reported under the id the client sent for it.
    expect(await createGoal(MILESTONE)).toEqual({
      data: { id: expect.stringMatching(UUID), measureIds: { [MEASURE_ID]: EXISTING_ID } },
    })
    expect(resolveKeyedMeasures).toHaveBeenCalledWith(db, USER, {
      measures: [{ ...NEW_MEASURE_ROW, key: 'run_distance' }],
      targets: [TARGET_ROW, expect.objectContaining({ kind: 'checkpoint' })],
    })
    const [, plan] = vi.mocked(writeNewGoal).mock.calls[0]!
    expect(plan.measures).toEqual([])
    expect(plan.targets).toEqual([{ ...TARGET_ROW, measureId: EXISTING_ID }])
    // The reused measure is read back as the caller's own; no new measure, so no cap count.
    expect(m.selectWhere).toHaveBeenCalledWith({
      and: [{ eq: ['measures.userId', USER] }, { in: ['measures.id', [EXISTING_ID]] }],
    })
    expect(m.count).toHaveBeenCalledTimes(1)
  })

  it('reports a failed measure lookup as a failed save', async () => {
    vi.mocked(resolveKeyedMeasures).mockRejectedValueOnce(new Error('db down'))
    expect(await createGoal(MILESTONE)).toEqual({ error: 'Failed to save goal' })
    expect(writeNewGoal).not.toHaveBeenCalled()
  })

  it('names a template measure’s taken name and the way forward, and writes nothing', async () => {
    vi.mocked(resolveKeyedMeasures).mockRejectedValueOnce(new KeyedMeasureNameTaken('Run Distance'))
    expect(await createGoal(MILESTONE)).toEqual({ error: TAKEN_IN_ANOTHER_DIMENSION })
    expect(writeNewGoal).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('maps the measure-name unique violation, and any other failure, by constraint', async () => {
    const nameClash = { code: '23505', constraint: 'measures_user_name_idx' }
    vi.mocked(writeNewGoal).mockRejectedValueOnce(Object.assign(new Error('x'), nameClash))
    expect(await createGoal(INPUT)).toEqual({ error: 'A measure with that name already exists' })
    vi.mocked(writeNewGoal).mockRejectedValueOnce(
      Object.assign(new Error('wrapped'), { cause: nameClash }),
    )
    expect(await createGoal(INPUT)).toEqual({ error: 'A measure with that name already exists' })
    // A client-chosen measure id already in use is not a name clash.
    vi.mocked(writeNewGoal).mockRejectedValueOnce(
      Object.assign(new Error('x'), { code: '23505', constraint: 'measures_pkey' }),
    )
    expect(await createGoal(INPUT)).toEqual({ error: 'Failed to save goal' })
    vi.mocked(writeNewGoal).mockRejectedValueOnce(Object.assign(new Error('x'), { code: '23505' }))
    expect(await createGoal(INPUT)).toEqual({ error: 'Failed to save goal' })
    vi.mocked(writeNewGoal).mockRejectedValueOnce(new Error('db down'))
    expect(await createGoal(INPUT)).toEqual({ error: 'Failed to save goal' })
    expect(logger.error).toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('saveGoalChanges', () => {
  const TARGET_ID = '55555555-5555-4555-8555-555555555555'
  const ADDED_ID = '66666666-6666-4666-8666-666666666666'
  const OWNED = {
    kind: 'milestone',
    startedOn: '2026-11-01',
    targetDate: '2027-06-01',
    archivedAt: null,
    asRead: '2026-12-01 10:00:00.123456+00',
  }
  const STORED = {
    id: TARGET_ID,
    position: 3,
    measureId: EXISTING_ID,
    label: 'Main',
    kind: 'reach',
    window: 'entry',
    aggregation: 'latest',
    comparator: 'lte',
    value: 75,
    valueHi: null,
    baseline: null,
    startsOn: null,
    dueOn: null,
  }
  const ADDED = {
    id: ADDED_ID,
    replaces: TARGET_ID,
    measureId: EXISTING_ID,
    label: 'Stretch',
    kind: 'reach',
    window: 'entry',
    aggregation: 'latest',
    comparator: 'lte',
    value: 70,
  }
  const written = (): unknown => vi.mocked(writeGoalEdit).mock.calls[0]?.[1]

  beforeEach(() => {
    vi.mocked(writeGoalEdit).mockResolvedValue(true)
    m.selectRows = [[OWNED], [STORED], [{ id: EXISTING_ID }]]
  })

  it('writes only what the edit names, as the session user', async () => {
    const shown = { label: 'Main', kind: 'reach', aggregation: 'latest' }
    const edited = [{ id: TARGET_ID, shown, value: 72 }]
    expect(await saveGoalChanges({ id: GOAL_ID, title: 'Spring', edited })).toEqual({
      data: { id: GOAL_ID },
    })
    expect(written()).toMatchObject({
      userId: 'user-1',
      goalId: GOAL_ID,
      asRead: OWNED.asRead,
      goal: { title: 'Spring' },
      edited: [{ id: TARGET_ID, set: { value: 72 } }],
      added: [],
      removed: [],
      measures: [],
    })
  })

  it('adds a target from today, in the place of the one it replaces', async () => {
    expect(await saveGoalChanges({ id: GOAL_ID, added: [ADDED] })).toHaveProperty('data')
    expect(written()).toMatchObject({
      added: [{ id: ADDED_ID, position: 3, startsOn: TODAY, label: 'Stretch' }],
      removed: [TARGET_ID],
    })
    vi.mocked(writeGoalEdit).mockClear()
    m.selectRows = [[OWNED], [STORED], [{ id: EXISTING_ID }]]
    const last = { ...ADDED, replaces: undefined }
    expect(await saveGoalChanges({ id: GOAL_ID, added: [last] })).toHaveProperty('data')
    expect(written()).toHaveProperty('added.0.position', 4)
  })

  it('refuses a measure that is not the caller’s, and an edit that no longer fits', async () => {
    m.selectRows = [[OWNED], [STORED], []]
    expect(await saveGoalChanges({ id: GOAL_ID, added: [ADDED] })).toHaveProperty('error')
    m.selectRows = [[OWNED], [STORED]]
    expect(await saveGoalChanges({ id: GOAL_ID, removed: [TARGET_ID] })).toHaveProperty('error')
    expect(writeGoalEdit).not.toHaveBeenCalled()
  })

  it('refuses a signed-out caller and a bad input, whole goals of an older page included', async () => {
    expect(await saveGoalChanges({ id: GOAL_ID, targets: [] })).toHaveProperty('error')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await saveGoalChanges({ id: GOAL_ID })).toHaveProperty('error')
    expect(writeGoalEdit).not.toHaveBeenCalled()
  })

  it('answers not found or archived, also when that happened since the first read', async () => {
    m.selectRows = [[]]
    const missing = await saveGoalChanges({ id: GOAL_ID })
    m.selectRows = [[{ ...OWNED, archivedAt: new Date() }]]
    const archived = await saveGoalChanges({ id: GOAL_ID })
    expect(archived).not.toEqual(missing)
    expect(writeGoalEdit).not.toHaveBeenCalled()
    vi.mocked(writeGoalEdit).mockResolvedValue(false)
    m.selectRows = [[OWNED], [STORED], [{ ...OWNED, archivedAt: new Date() }]]
    expect(await saveGoalChanges({ id: GOAL_ID })).toEqual(archived)
    m.selectRows = [[OWNED], [STORED], []]
    expect(await saveGoalChanges({ id: GOAL_ID })).toEqual(missing)
  })

  it('merges again with the goal as it is now when another write came first', async () => {
    vi.mocked(writeGoalEdit).mockResolvedValueOnce(false)
    const now = { ...OWNED, asRead: 'later' }
    m.selectRows = [[OWNED], [STORED], [now], [{ ...STORED, position: 5 }]]
    const measure = { id: MEASURE_ID, name: 'Laps', dimension: 'count' }
    const last = { ...ADDED, replaces: undefined, measureId: MEASURE_ID }
    const edit = { id: GOAL_ID, measures: [measure], added: [last] }
    expect(await saveGoalChanges(edit)).toEqual({ data: { id: GOAL_ID } })
    expect(vi.mocked(writeGoalEdit).mock.calls.map(([, plan]) => plan)).toMatchObject([
      { asRead: OWNED.asRead, added: [{ position: 4 }] },
      { asRead: 'later', added: [{ position: 6 }] },
    ])
    // A new measure an earlier save stored already does not count twice.
    expect(m.count).toHaveBeenCalledWith(expect.anything(), {
      and: [{ eq: ['measures.userId', USER] }, { not: { in: ['measures.id', [MEASURE_ID]] } }],
    })
  })

  it('gives up after three tries, and logs it', async () => {
    vi.mocked(writeGoalEdit).mockResolvedValue(false)
    m.selectRows = [1, 2, 3, 4].flatMap(() => [[OWNED], [STORED]])
    expect(await saveGoalChanges({ id: GOAL_ID, title: 'Spring' })).toEqual({
      error: GOAL_SAVE_FAILED,
    })
    expect(writeGoalEdit).toHaveBeenCalledTimes(3)
    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('answers a failed write plainly', async () => {
    vi.mocked(writeGoalEdit).mockRejectedValue(new Error('down'))
    expect(await saveGoalChanges({ id: GOAL_ID })).toHaveProperty('error')
  })
})

describe('archiveGoal', () => {
  it('stamps archivedAt by id AND user', async () => {
    expect(await archiveGoal({ id: GOAL_ID, archived: true })).toEqual({
      data: { id: GOAL_ID, archived: true },
    })
    expect(m.updateSet).toHaveBeenCalledWith({ archivedAt: NOW, updatedAt: NOW })
    expect(m.updateWhere).toHaveBeenCalledWith({
      and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }],
    })
  })

  it('restores under the active cap only', async () => {
    expect(await archiveGoal({ id: GOAL_ID, archived: false })).toHaveProperty('data')
    expect(m.updateSet).toHaveBeenCalledWith({ archivedAt: null, updatedAt: NOW })
    m.count.mockResolvedValueOnce(MAX_ACTIVE_GOALS)
    expect(await archiveGoal({ id: GOAL_ID, archived: false })).toEqual({
      error: `You can have ${MAX_ACTIVE_GOALS} active goals`,
    })
  })

  it('refuses bad input, an unknown goal, a signed-out caller and a failed write', async () => {
    expect(await archiveGoal({ id: GOAL_ID })).toHaveProperty('error')
    m.returning.mockResolvedValueOnce([])
    expect(await archiveGoal({ id: GOAL_ID, archived: true })).toEqual({ error: 'Goal not found' })
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await archiveGoal({ id: GOAL_ID, archived: true })).toEqual({ error: 'Unauthorized' })
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await archiveGoal({ id: GOAL_ID, archived: true })).toEqual({
      error: 'Failed to save goal',
    })
  })
})

describe('deleteGoal', () => {
  it('deletes by id AND user', async () => {
    expect(await deleteGoal({ id: GOAL_ID })).toEqual({ data: { id: GOAL_ID } })
    expect(m.deleteWhere).toHaveBeenCalledWith({
      and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }],
    })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it('refuses bad input, an unknown goal, a signed-out caller and a failed write', async () => {
    expect(await deleteGoal({ id: GOAL_ID, userId: USER })).toHaveProperty('error')
    m.returning.mockResolvedValueOnce([])
    expect(await deleteGoal({ id: GOAL_ID })).toEqual({ error: 'Goal not found' })
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await deleteGoal({ id: GOAL_ID })).toEqual({ error: 'Unauthorized' })
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await deleteGoal({ id: GOAL_ID })).toEqual({ error: 'Failed to delete goal' })
  })
})

describe('setGoalShareLevel', () => {
  const ownGoalWhere = { and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }] }

  it.each(['private', 'progress'] as const)(
    'stores %s on the goal by id AND user',
    async (shareLevel) => {
      expect(await setGoalShareLevel({ id: GOAL_ID, shareLevel })).toEqual({
        data: { id: GOAL_ID, shareLevel },
      })
      expect(m.updateSet).toHaveBeenCalledWith({ shareLevel, updatedAt: NOW })
      expect(m.updateWhere).toHaveBeenCalledWith(ownGoalWhere)
      expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
    },
  )

  it.each([
    ['the values level (unused in v1)', { id: GOAL_ID, shareLevel: 'values' }],
    ['an unknown level', { id: GOAL_ID, shareLevel: 'public' }],
    ['a user id', { id: GOAL_ID, shareLevel: 'progress', userId: USER }],
    ['a bad id', { id: 'nope', shareLevel: 'progress' }],
  ])('refuses %s and writes nothing', async (_name, input) => {
    expect(await setGoalShareLevel(input)).toHaveProperty('error')
    expect(m.updateSet).not.toHaveBeenCalled()
  })

  it('refuses an unknown goal, a signed-out caller and a failed write', async () => {
    const input = { id: GOAL_ID, shareLevel: 'progress' }
    m.returning.mockResolvedValueOnce([])
    expect(await setGoalShareLevel(input)).toEqual({ error: 'Goal not found' })
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await setGoalShareLevel(input)).toEqual({ error: 'Unauthorized' })
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await setGoalShareLevel(input)).toEqual({ error: 'Failed to save goal' })
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'setGoalShareLevel failed')
  })
})

describe('setGoalDoneEvent', () => {
  const input = { goalId: GOAL_ID, eventId: EVENT_ID }
  const MILESTONE_GOAL = { id: GOAL_ID, kind: 'milestone', archivedAt: null }
  const ONE_OFF = { id: EVENT_ID, seriesId: null }
  const ownGoalWhere = { and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }] }
  // The write itself refuses an archived goal, so a concurrent archive cannot slip through,
  // and an ongoing one, so a concurrent edit to ongoing never keeps a done event (#279).
  const activeGoalWhere = {
    and: [
      { and: [ownGoalWhere, { isNull: 'goals.archivedAt' }] },
      { eq: ['goals.kind', 'milestone'] },
    ],
  }
  const ARCHIVED_GOAL = { ...MILESTONE_GOAL, archivedAt: new Date('2026-12-01T12:00:00Z') }
  const ownEventWhere = { and: [{ eq: ['events.id', EVENT_ID] }, { eq: ['events.userId', USER] }] }

  it('refuses a signed-out caller before any read or write', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Unauthorized' })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(m.selectWhere).not.toHaveBeenCalled()
    expect(m.updateSet).not.toHaveBeenCalled()
  })

  it('refuses when rate limited', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Too many requests' })
    expect(m.selectWhere).not.toHaveBeenCalled()
  })

  it('rejects a userId key and malformed ids (strict) before any read', async () => {
    expect(await setGoalDoneEvent({ ...input, userId: 'someone-else' })).toHaveProperty('error')
    expect(await setGoalDoneEvent({ goalId: GOAL_ID })).toHaveProperty('error')
    expect(await setGoalDoneEvent({ goalId: GOAL_ID, eventId: 'nope' })).toHaveProperty('error')
    expect(m.selectWhere).not.toHaveBeenCalled()
    expect(m.updateSet).not.toHaveBeenCalled()
  })

  it('sets the event on the caller’s milestone, every read and the write owner-bound', async () => {
    m.selectRows = [[MILESTONE_GOAL], [ONE_OFF]]
    expect(await setGoalDoneEvent(input)).toEqual({
      data: { goalId: GOAL_ID, eventId: EVENT_ID },
    })
    expect(m.selectWhere).toHaveBeenNthCalledWith(1, ownGoalWhere)
    expect(m.selectWhere).toHaveBeenNthCalledWith(2, ownEventWhere)
    expect(m.updateSet).toHaveBeenCalledWith({ doneEventId: EVENT_ID, updatedAt: NOW })
    expect(m.updateWhere).toHaveBeenCalledWith(activeGoalWhere)
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it('answers not found for another user’s goal, and writes nothing', async () => {
    // The owner-bound read finds no row for a goal id that belongs to someone else.
    m.selectRows = [[]]
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Goal not found' })
    expect(m.selectWhere).toHaveBeenCalledTimes(1)
    expect(m.selectWhere).toHaveBeenCalledWith(ownGoalWhere)
    expect(m.updateSet).not.toHaveBeenCalled()
  })

  it('answers not found for another user’s event, and writes nothing', async () => {
    m.selectRows = [[MILESTONE_GOAL], []]
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Event not found' })
    expect(m.selectWhere).toHaveBeenNthCalledWith(2, ownEventWhere)
    expect(m.updateSet).not.toHaveBeenCalled()
  })

  it('refuses to set a done event on an archived goal, and writes nothing', async () => {
    m.selectRows = [[ARCHIVED_GOAL]]
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Restore this goal to edit it' })
    // Refused before the event is read.
    expect(m.selectWhere).toHaveBeenCalledTimes(1)
    expect(m.updateSet).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses to clear the done event of an archived goal, and writes nothing', async () => {
    m.selectRows = [[ARCHIVED_GOAL]]
    expect(await setGoalDoneEvent({ goalId: GOAL_ID, eventId: null })).toEqual({
      error: 'Restore this goal to edit it',
    })
    expect(m.updateSet).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses an ongoing goal before reading the event', async () => {
    m.selectRows = [[{ id: GOAL_ID, kind: 'ongoing', archivedAt: null }]]
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Only a milestone has a done event' })
    expect(m.selectWhere).toHaveBeenCalledTimes(1)
    expect(m.updateSet).not.toHaveBeenCalled()
  })

  it('refuses an occurrence of a series', async () => {
    m.selectRows = [[MILESTONE_GOAL], [{ id: EVENT_ID, seriesId: 'series-1' }]]
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Pick a one-off event' })
    expect(m.updateSet).not.toHaveBeenCalled()
  })

  it('clears the done event with null, reading no event', async () => {
    m.selectRows = [[MILESTONE_GOAL]]
    expect(await setGoalDoneEvent({ goalId: GOAL_ID, eventId: null })).toEqual({
      data: { goalId: GOAL_ID, eventId: null },
    })
    expect(m.selectWhere).toHaveBeenCalledTimes(1)
    expect(m.updateSet).toHaveBeenCalledWith({ doneEventId: null, updatedAt: NOW })
    expect(m.updateWhere).toHaveBeenCalledWith(activeGoalWhere)
  })

  it('answers not found when the goal went away before the write', async () => {
    m.selectRows = [[MILESTONE_GOAL], [ONE_OFF]]
    m.returning.mockResolvedValueOnce([])
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Goal not found' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('never throws: a failed read or write is a failed save', async () => {
    m.selectRows = [[MILESTONE_GOAL], [ONE_OFF]]
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Failed to save goal' })
    m.selectWhere.mockImplementationOnce(() => {
      throw new Error('db down')
    })
    expect(await setGoalDoneEvent(input)).toEqual({ error: 'Failed to save goal' })
    expect(logger.error).toHaveBeenCalledTimes(2)
  })
})

describe('module boundary', () => {
  it("is a 'use server' file exporting only async functions", async () => {
    const source = readFileSync(join(__dirname, 'goals.ts'), 'utf8')
    expect(source.startsWith("'use server'")).toBe(true)
    const mod = await import('./goals')
    for (const value of Object.values(mod)) {
      expect(value).toBeTypeOf('function')
      expect((value as () => unknown).constructor.name).toBe('AsyncFunction')
    }
  })
})
