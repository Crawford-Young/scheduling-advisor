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
import { replaceGoal, resolveKeyedMeasures, writeNewGoal } from '@/server/goal-writes'
import { MAX_ACTIVE_GOALS, MAX_BACKFILL_DAYS, MAX_MEASURES } from '@/lib/schemas/goals'
import { archiveGoal, createGoal, deleteGoal, setGoalDoneEvent, updateGoal } from './goals'

const USER = 'user-1'
const NOW = new Date('2026-12-08T03:00:00Z')
const TODAY = '2026-12-07' // New York
const MEASURE_ID = '11111111-1111-4111-8111-111111111111'
const EXISTING_ID = '22222222-2222-4222-8222-222222222222'
const GOAL_ID = '33333333-3333-4333-8333-333333333333'
const EVENT_ID = '44444444-4444-4444-8444-444444444444'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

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
  vi.mocked(replaceGoal).mockResolvedValue(undefined)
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
    expect(await createGoal({ ...MILESTONE, targetDate: '2026-12-08' })).toHaveProperty('data')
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

  const OWNED = { id: GOAL_ID, startedOn: '2026-11-01' }

  it('turns a goal into a milestone dated after its own start', async () => {
    const milestone = { ...update, kind: 'milestone', targetDate: '2026-11-02' }
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    expect(await updateGoal({ ...milestone, templateKeys: ['marathon'] })).toHaveProperty('data')
    expect(vi.mocked(replaceGoal).mock.calls[0]![1]).toMatchObject({
      kind: 'milestone',
      targetDate: '2026-11-02',
      templateKeys: ['marathon'],
    })
    // A past date is fine on an edit, as long as it is after the goal's start.
    m.selectRows = [[OWNED]]
    expect(await updateGoal({ ...milestone, targetDate: '2026-11-01' })).toEqual({
      error: 'The target date must be after the goal starts',
    })
    expect(replaceGoal).toHaveBeenCalledTimes(1)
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
      targets: [{ ...TARGET_ROW, measureId: EXISTING_ID }],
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

  it('refuses a target starting further back than the backfill window', async () => {
    const old = {
      ...update,
      targets: [{ ...WEEKLY, measureId: EXISTING_ID, startsOn: '2025-12-06' }],
    }
    expect(await updateGoal(old)).toEqual({
      error: `A target can start at most ${MAX_BACKFILL_DAYS} days before today`,
    })
    expect(replaceGoal).not.toHaveBeenCalled()
  })

  it('refuses when unauthorized and reports a failed write', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await updateGoal(update)).toEqual({ error: 'Unauthorized' })
    m.selectRows = [[OWNED], [{ id: EXISTING_ID }]]
    vi.mocked(replaceGoal).mockRejectedValueOnce(new Error('db down'))
    expect(await updateGoal(update)).toEqual({ error: 'Failed to save goal' })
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

describe('setGoalDoneEvent', () => {
  const input = { goalId: GOAL_ID, eventId: EVENT_ID }
  const MILESTONE_GOAL = { id: GOAL_ID, kind: 'milestone' }
  const ONE_OFF = { id: EVENT_ID, seriesId: null }
  const ownGoalWhere = { and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }] }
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
    expect(m.updateWhere).toHaveBeenCalledWith(ownGoalWhere)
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

  it('refuses an ongoing goal before reading the event', async () => {
    m.selectRows = [[{ id: GOAL_ID, kind: 'ongoing' }]]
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
    expect(m.updateWhere).toHaveBeenCalledWith(ownGoalWhere)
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
