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
vi.mock('@/server/goal-writes', () => ({ writeNewGoal: vi.fn(), replaceGoal: vi.fn() }))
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
  goals: { id: 'goals.id', userId: 'goals.userId', archivedAt: 'goals.archivedAt' },
  measures: { id: 'measures.id', userId: 'measures.userId' },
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
import { replaceGoal, writeNewGoal } from '@/server/goal-writes'
import { MAX_ACTIVE_GOALS, MAX_BACKFILL_DAYS, MAX_MEASURES } from '@/lib/schemas/goals'
import { archiveGoal, createGoal, deleteGoal, updateGoal } from './goals'

const USER = 'user-1'
const NOW = new Date('2026-12-08T03:00:00Z')
const TODAY = '2026-12-07' // New York
const MEASURE_ID = '11111111-1111-4111-8111-111111111111'
const EXISTING_ID = '22222222-2222-4222-8222-222222222222'
const GOAL_ID = '33333333-3333-4333-8333-333333333333'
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
      startedOn: TODAY,
      measures: [{ id: MEASURE_ID, name: 'Run distance', dimension: 'distance', freeUnit: null }],
      targets: [TARGET_ROW],
      now: NOW,
    })
    expect(result).toEqual({ data: { id: plan.goalId } })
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

  it('refuses a goal that is not the caller’s', async () => {
    m.selectRows = [[]]
    expect(await updateGoal(update)).toEqual({ error: 'Goal not found' })
    expect(m.selectWhere).toHaveBeenCalledWith({
      and: [{ eq: ['goals.id', GOAL_ID] }, { eq: ['goals.userId', USER] }],
    })
    expect(replaceGoal).not.toHaveBeenCalled()
  })

  it('replaces title and targets for the session user in one batch', async () => {
    m.selectRows = [[{ id: GOAL_ID }], [{ id: EXISTING_ID }]]
    expect(await updateGoal(update)).toEqual({ data: { id: GOAL_ID } })
    expect(replaceGoal).toHaveBeenCalledWith(db, {
      userId: USER,
      goalId: GOAL_ID,
      title: 'Run every week',
      measures: [],
      targets: [{ ...TARGET_ROW, measureId: EXISTING_ID }],
      now: NOW,
    })
    expect(m.count).not.toHaveBeenCalled()
  })

  it('caps new measures and validates input first', async () => {
    expect(await updateGoal({ ...update, userId: USER })).toHaveProperty('error')
    m.selectRows = [[{ id: GOAL_ID }]]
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
    m.selectRows = [[{ id: GOAL_ID }], [{ id: EXISTING_ID }]]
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
