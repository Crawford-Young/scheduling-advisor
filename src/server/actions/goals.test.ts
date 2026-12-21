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
  replaceGoal: vi.fn(),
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
}))

import { auth } from '@/auth'
import { db } from '@/db'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { getViewerTimeZone } from '@/server/viewer-zone'
import {
  KeyedMeasureNameTaken,
  replaceGoal,
  resolveKeyedMeasures,
  writeNewGoal,
} from '@/server/goal-writes'
import { MAX_ACTIVE_GOALS, MAX_BACKFILL_DAYS, MAX_MEASURES } from '@/lib/schemas/goals'
import {
  archiveGoal,
  createGoal,
  deleteGoal,
  setGoalDoneEvent,
  setGoalShareLevel,
  updateGoal,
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
  vi.mocked(replaceGoal).mockResolvedValue(true)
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

describe('updateGoal', () => {
  const update = {
    ...INPUT,
    id: GOAL_ID,
    measures: [],
    targets: [{ ...WEEKLY, measureId: EXISTING_ID }],
  }

  const OWNED = { id: GOAL_ID, startedOn: '2026-11-01', targetDate: null, archivedAt: null }
  const DATE_ERROR = { error: 'The target date must be after the goal starts' }
  const TARGET_ID = '55555555-5555-4555-8555-555555555555'

  it('turns a goal into a milestone dated after today in the zone', async () => {
    const milestone = { ...update, kind: 'milestone', targetDate: '2026-12-08' }
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    expect(await updateGoal({ ...milestone, templateKeys: ['marathon'] })).toHaveProperty('data')
    expect(vi.mocked(replaceGoal).mock.calls[0]![1]).toMatchObject({
      kind: 'milestone',
      targetDate: '2026-12-08',
      templateKeys: ['marathon'],
    })
    // A date the goal did not have is a changed one: today is too early.
    m.selectRows = [[OWNED]]
    expect(await updateGoal({ ...milestone, targetDate: TODAY })).toEqual(DATE_ERROR)
    expect(replaceGoal).toHaveBeenCalledTimes(1)
  })

  it('saves a milestone whose own date has passed, as long as the date is not changed', async () => {
    const past = { ...OWNED, targetDate: '2026-12-01' }
    const milestone = { ...update, kind: 'milestone', targetDate: '2026-12-01' }
    m.selectRows = [[past], [{ id: EXISTING_ID }]]
    expect(await updateGoal({ ...milestone, title: 'Renamed' })).toHaveProperty('data')
    expect(vi.mocked(replaceGoal).mock.calls[0]![1]).toMatchObject({
      title: 'Renamed',
      targetDate: '2026-12-01',
    })
    // Moving it, even later, to a day that is not after today is refused.
    m.selectRows = [[past]]
    expect(await updateGoal({ ...milestone, targetDate: '2026-12-05' })).toEqual(DATE_ERROR)
    m.selectRows = [[past], [{ id: EXISTING_ID }]]
    expect(await updateGoal({ ...milestone, targetDate: '2026-12-08' })).toHaveProperty('data')
    expect(replaceGoal).toHaveBeenCalledTimes(2)
  })

  it('keeps a changed date after the goal’s own start when that is later than today', async () => {
    // The viewer moved zones since the goal was made, so its start is ahead of their today.
    const ahead = { ...OWNED, startedOn: '2026-12-09' }
    const milestone = { ...update, kind: 'milestone', targetDate: '2026-12-09' }
    m.selectRows = [[ahead]]
    expect(await updateGoal(milestone)).toEqual(DATE_ERROR)
    expect(replaceGoal).not.toHaveBeenCalled()
  })

  it('resolves keyed measures for the session user before the replace', async () => {
    vi.mocked(resolveKeyedMeasures).mockResolvedValueOnce({
      measures: [],
      targets: [{ ...TARGET_ROW, measureId: EXISTING_ID }],
    })
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    const keyed = { ...INPUT, id: GOAL_ID, measures: [{ ...INPUT.measures[0], key: 'sleep' }] }
    expect(await updateGoal(keyed)).toHaveProperty('data')
    expect(vi.mocked(resolveKeyedMeasures).mock.calls[0]![1]).toBe(USER)
    expect(vi.mocked(replaceGoal).mock.calls[0]![1]).toMatchObject({
      measures: [],
      targets: [{ measureId: EXISTING_ID }],
    })
    m.selectRows = [[OWNED]]
    vi.mocked(resolveKeyedMeasures).mockRejectedValueOnce(new Error('db down'))
    expect(await updateGoal(keyed)).toEqual({ error: 'Failed to save goal' })
  })

  it('refuses an archived goal, as its edit page does, and writes nothing', async () => {
    m.selectRows = [[{ ...OWNED, archivedAt: new Date('2026-12-01T12:00:00Z') }]]
    expect(await updateGoal(update)).toEqual({ error: 'Restore this goal to edit it' })
    expect(replaceGoal).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses a checkpoint outside the goal, from its stored start to the date sent', async () => {
    const RACE = { ...OWNED, startedOn: '2026-06-01', targetDate: '2027-04-04' }
    const dated = (dueOn: string): unknown => ({
      ...update,
      kind: 'milestone',
      targetDate: '2027-04-04',
      targets: [{ ...CHECKPOINT, id: TARGET_ID, measureId: EXISTING_ID, dueOn }],
    })
    const kept = { id: TARGET_ID, measureId: EXISTING_ID, baseline: null, startsOn: null }
    m.selectRows = [[RACE]]
    expect(await updateGoal(dated('2026-05-31'))).toEqual({
      error: 'A checkpoint cannot be before the goal starts',
    })
    m.selectRows = [[RACE]]
    expect(await updateGoal(dated('2027-04-05'))).toEqual({
      error: 'A checkpoint cannot be after the target date',
    })
    expect(replaceGoal).not.toHaveBeenCalled()
    // A checkpoint already behind today is still inside the goal: an old goal has them.
    m.selectRows = [[RACE], [kept], [{ id: EXISTING_ID }]]
    expect(await updateGoal(dated('2026-07-01'))).toEqual({ data: { id: GOAL_ID } })
  })

  it('refuses a goal archived after the read: the batch itself matched no active goal', async () => {
    // The re-read after the refusal still finds the caller's goal: it was archived.
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }], [{ id: GOAL_ID }]]
    vi.mocked(replaceGoal).mockResolvedValueOnce(false)
    expect(await updateGoal(update)).toEqual({ error: 'Restore this goal to edit it' })
    expect(m.selectWhere).toHaveBeenLastCalledWith({
      and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }],
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('answers that a goal deleted mid-edit is gone, not that it needs restoring', async () => {
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }], []]
    vi.mocked(replaceGoal).mockResolvedValueOnce(false)
    expect(await updateGoal(update)).toEqual({ error: 'Goal not found' })
    expect(m.selectWhere).toHaveBeenLastCalledWith({
      and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }],
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('names a template measure’s taken name on an edit too, and writes nothing', async () => {
    m.selectRows = [[OWNED]]
    vi.mocked(resolveKeyedMeasures).mockRejectedValueOnce(new KeyedMeasureNameTaken('Run Distance'))
    expect(await updateGoal(update)).toEqual({ error: TAKEN_IN_ANOTHER_DIMENSION })
    expect(replaceGoal).not.toHaveBeenCalled()
  })

  it('refuses a goal that is not the caller’s', async () => {
    m.selectRows = [[]]
    expect(await updateGoal(update)).toEqual({ error: 'Goal not found' })
    expect(m.selectWhere).toHaveBeenCalledWith({
      and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }],
    })
    expect(replaceGoal).not.toHaveBeenCalled()
  })

  it('replaces title and targets for the session user in one batch', async () => {
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    expect(await updateGoal(update)).toEqual({ data: { id: GOAL_ID } })
    expect(replaceGoal).toHaveBeenCalledWith(db, {
      userId: USER,
      goalId: GOAL_ID,
      title: 'Run every week',
      kind: 'ongoing',
      targetDate: null,
      measures: [],
      // A target with no stored row behind it is new to the goal: it counts from today.
      targets: [{ ...TARGET_ROW, measureId: EXISTING_ID, startsOn: TODAY }],
      now: NOW,
    })
    expect(m.count).not.toHaveBeenCalled()
  })

  it('caps new measures and validates input first', async () => {
    expect(await updateGoal({ ...update, userId: USER })).toHaveProperty('error')
    m.selectRows = [[OWNED]]
    m.count.mockResolvedValueOnce(MAX_MEASURES)
    expect(await updateGoal({ ...INPUT, id: GOAL_ID })).toEqual({
      error: `You can have ${MAX_MEASURES} measures`,
    })
  })

  it('refuses a new target sent with a start further back than the backfill window', async () => {
    const old = {
      ...update,
      targets: [{ ...WEEKLY, measureId: EXISTING_ID, startsOn: '2025-12-06' }],
    }
    m.selectRows = [[OWNED]]
    expect(await updateGoal(old)).toEqual({
      error: `A target can start at most ${MAX_BACKFILL_DAYS} days before today`,
    })
    expect(replaceGoal).not.toHaveBeenCalled()
  })

  it('starts a new target today, whatever start the client sent', async () => {
    const sent = {
      ...update,
      targets: [
        { ...WEEKLY, measureId: EXISTING_ID, startsOn: '2026-06-01' },
        { ...WEEKLY, measureId: EXISTING_ID, label: 'Second', startsOn: '2027-03-01' },
      ],
    }
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    expect(await updateGoal(sent)).toEqual({ data: { id: GOAL_ID } })
    const [, plan] = vi.mocked(replaceGoal).mock.calls[0]!
    expect(plan.targets.map((t) => t.startsOn)).toEqual([TODAY, TODAY])
  })

  it('refuses a new target due today or earlier: it starts today', async () => {
    const due = (dueOn: string): unknown => ({
      ...update,
      targets: [{ ...CHECKPOINT, measureId: EXISTING_ID, kind: 'reach', dueOn }],
    })
    m.selectRows = [[OWNED]]
    expect(await updateGoal(due(TODAY))).toEqual({
      error: 'The due date must be after the start date',
    })
    expect(replaceGoal).not.toHaveBeenCalled()
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    expect(await updateGoal(due('2026-12-08'))).toEqual({ data: { id: GOAL_ID } })
  })

  it('refuses when unauthorized and reports a failed write', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await updateGoal(update)).toEqual({ error: 'Unauthorized' })
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    vi.mocked(replaceGoal).mockRejectedValueOnce(new Error('db down'))
    expect(await updateGoal(update)).toEqual({ error: 'Failed to save goal' })
  })
})

describe('updateGoal keeping targets', () => {
  const TARGET_ID = '55555555-5555-4555-8555-555555555555'
  const OWNED = { id: GOAL_ID, startedOn: '2026-11-01', targetDate: null, archivedAt: null }
  const CHANGE = {
    id: TARGET_ID,
    measureId: EXISTING_ID,
    label: 'Lose 5 kg',
    kind: 'change',
    window: 'entry',
    aggregation: 'latest',
    value: -5,
    baseline: 90,
  } as const
  const update = { title: 'Lose weight', id: GOAL_ID, targets: [CHANGE] }
  const stored = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: TARGET_ID,
    measureId: EXISTING_ID,
    baseline: 82,
    startsOn: null,
    ...fields,
  })
  const written = (): Record<string, unknown> =>
    vi.mocked(replaceGoal).mock.calls.at(-1)![1].targets[0] as unknown as Record<string, unknown>

  it('edits a stored target in place and never re-captures its baseline', async () => {
    m.selectRows = [[OWNED], [stored()], [{ id: EXISTING_ID }]]
    expect(await updateGoal(update)).toEqual({ data: { id: GOAL_ID } })
    expect(written()).toMatchObject({ id: TARGET_ID, value: -5, baseline: 82 })
    // The stored targets are read by the goal AND the session user.
    expect(m.selectWhere).toHaveBeenCalledWith({
      and: [{ eq: ['goalTargets.goalId', GOAL_ID] }, { eq: ['goalTargets.userId', USER] }],
    })
  })

  it('treats a change of measure as a delete and an add, capturing the sent baseline', async () => {
    m.selectRows = [[OWNED], [stored({ measureId: MEASURE_ID })], [{ id: EXISTING_ID }]]
    expect(await updateGoal(update)).toHaveProperty('data')
    // The added target counts from today, not from the goal's start.
    expect(written()).toMatchObject({ measureId: EXISTING_ID, baseline: 90, startsOn: TODAY })
    expect(written()).not.toHaveProperty('id')
  })

  it('keeps a stored target’s own start, however old, and ignores the one sent', async () => {
    // 400 days before today: past the backfill bound a new target is held to.
    const longAgo = '2025-11-02'
    m.selectRows = [[OWNED], [stored({ startsOn: longAgo })], [{ id: EXISTING_ID }]]
    expect(await updateGoal({ ...update, targets: [{ ...CHANGE, startsOn: longAgo }] })).toEqual({
      data: { id: GOAL_ID },
    })
    expect(written()).toMatchObject({ id: TARGET_ID, startsOn: longAgo })
    // A start the client made up is not stored, set or unset.
    m.selectRows = [[OWNED], [stored({ startsOn: longAgo })], [{ id: EXISTING_ID }]]
    expect(
      await updateGoal({ ...update, targets: [{ ...CHANGE, startsOn: '2026-12-01' }] }),
    ).toHaveProperty('data')
    expect(written()).toMatchObject({ id: TARGET_ID, startsOn: longAgo })
    m.selectRows = [[OWNED], [stored()], [{ id: EXISTING_ID }]]
    expect(
      await updateGoal({ ...update, targets: [{ ...CHANGE, startsOn: '2026-12-01' }] }),
    ).toHaveProperty('data')
    expect(written()).toMatchObject({ id: TARGET_ID, startsOn: null })
  })

  it('refuses a kept target due on or before its stored start, writing nothing', async () => {
    // Zod saw no start, so only the stored one can refuse this due date.
    m.selectRows = [[OWNED], [stored({ startsOn: '2026-12-01' })]]
    expect(await updateGoal({ ...update, targets: [{ ...CHANGE, dueOn: '2026-12-01' }] })).toEqual({
      error: 'The due date must be after the start date',
    })
    expect(replaceGoal).not.toHaveBeenCalled()
  })

  it('never edits a target id the caller’s goal does not hold', async () => {
    // Another user's target, or another goal's: the owner-bound read does not return it.
    m.selectRows = [[OWNED], [], [{ id: EXISTING_ID }]]
    expect(await updateGoal(update)).toHaveProperty('data')
    expect(written()).not.toHaveProperty('id')
  })

  it('captures a baseline the stored target never had', async () => {
    m.selectRows = [[OWNED], [stored({ baseline: null })], [{ id: EXISTING_ID }]]
    expect(await updateGoal(update)).toHaveProperty('data')
    expect(written()).toMatchObject({ id: TARGET_ID, baseline: 90 })
  })

  it('keeps the baseline on a reach and drops it for a maintain kind', async () => {
    const reach = { ...CHANGE, kind: 'reach', comparator: 'lte', value: 77, baseline: undefined }
    m.selectRows = [[OWNED], [stored()], [{ id: EXISTING_ID }]]
    expect(await updateGoal({ ...update, targets: [reach] })).toHaveProperty('data')
    expect(written()).toMatchObject({ id: TARGET_ID, kind: 'reach', baseline: 82 })
    const below = { ...CHANGE, kind: 'below', value: 77, baseline: undefined }
    m.selectRows = [[OWNED], [stored()], [{ id: EXISTING_ID }]]
    expect(await updateGoal({ ...update, targets: [below] })).toHaveProperty('data')
    expect(written()).toMatchObject({ id: TARGET_ID, kind: 'below', baseline: null })
  })

  it('refuses a change that ends below zero from the stored baseline, writing nothing', async () => {
    m.selectRows = [[OWNED], [stored({ baseline: 3 })], [{ id: EXISTING_ID }]]
    expect(await updateGoal(update)).toEqual({ error: 'The target value is out of range' })
    expect(replaceGoal).not.toHaveBeenCalled()
  })

  it('reads no stored targets when none is named', async () => {
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    const fresh = { ...CHANGE, id: undefined }
    expect(await updateGoal({ ...update, targets: [fresh] })).toHaveProperty('data')
    expect(m.selectWhere).toHaveBeenCalledTimes(2)
    expect(written()).toMatchObject({ baseline: 90 })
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
