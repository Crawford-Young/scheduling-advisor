import { beforeEach, describe, expect, it, vi } from 'vitest'
import { everyChange } from '@/lib/check-in-merge'
import type { CheckInResults, SessionPlan } from '@/lib/schemas/session-plan'

// saveCheckInChanges' call of the progression: when it runs, what it is handed, and
// that its failure never fails the save. The fake database answers by table,
// so it holds whichever way the previous check-in is read.

const state = vi.hoisted(() => ({
  event: {} as Record<string, unknown>,
  checkIn: null as Record<string, unknown> | null,
  written: [] as string[],
  insertRows: 1,
  failInsert: false,
  failUpdate: false,
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/check-in-entry-days', () => ({
  readCheckInTimes: vi.fn(),
  restampCheckInEntries: vi.fn(),
}))
vi.mock('@/server/session-progression', () => ({ progressUpcomingSessions: vi.fn() }))
vi.mock('@/db', async () => {
  const schema = await import('@/db/schema')
  function rowsOf(table: unknown): unknown[] {
    if (table === schema.events) return [state.event]
    if (table === schema.checkIns) return state.checkIn === null ? [] : [{ ...state.checkIn }]
    return []
  }
  /** A query that can be awaited after any of its steps. */
  function query(rows: () => unknown[]): Record<string, unknown> {
    const self: Record<string, unknown> = {
      then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
        Promise.resolve(rows()).then(resolve, reject),
    }
    for (const step of ['where', 'limit', 'orderBy', 'innerJoin', 'leftJoin', 'for']) {
      self[step] = () => self
    }
    return self
  }
  return {
    db: {
      batch: (queries: readonly unknown[]) => Promise.all(queries),
      select: () => ({ from: (table: unknown) => query(() => rowsOf(table)) }),
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          onConflictDoUpdate: () => ({
            returning: async () => {
              if (state.failInsert) throw new Error('db down')
              if (state.insertRows === 0) return []
              state.checkIn = { id: 'ci-1', ...values }
              state.written.push('check-in')
              return [{ id: 'ci-1' }]
            },
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: async () => {
            if (state.failUpdate) throw new Error('db down')
            state.written.push('status')
          },
        }),
      }),
    },
  }
})

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { CHECK_IN_GONE_ERROR } from '@/lib/refusals'
import { readCheckInTimes } from '@/server/check-in-entry-days'
import { progressUpcomingSessions } from '@/server/session-progression'
import { saveCheckInChanges } from './check-ins'

const USER_ID = 'user-1'
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const SERIES_ID = '1c9e2b7a-3d4f-4a5b-8c6d-7e8f9a0b1c2d'
const START_AT = new Date('2026-11-29T17:15:00.000Z')
const NOW = new Date('2026-12-01T09:00:00.000Z')
const NOTE = 'private words about today'

const PLAN: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'plank',
          name: 'Invented plank',
          dose: { kind: 'hold', holds: 1, holdSec: 30 },
          cues: [],
        },
      ],
    },
  ],
}
const DETAILS = [{ id: 'ex', kind: 'exercise', plan: PLAN, shared: false }]
const EARLIER: CheckInResults = [
  { itemId: 'plank', status: 'done', actual: { kind: 'hold', holdSec: [12] } },
]
const RESULTS: CheckInResults = [
  { itemId: 'plank', status: 'done', actual: { kind: 'hold', holdSec: [30] }, note: NOTE },
]

/** All a failed progression logs: ids and the error's name, nothing of its text. */
const PROGRESSION_LOG = [
  { userId: USER_ID, eventId: EVENT_ID, seriesId: SERIES_ID, errorName: 'Error' },
  'saveCheckInChanges: progression failed',
] as const

const save = (changed = everyChange(RESULTS)): ReturnType<typeof saveCheckInChanges> =>
  saveCheckInChanges({ eventId: EVENT_ID, routeChanged: true, results: RESULTS, changed })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.mocked(auth).mockResolvedValue({ user: { id: USER_ID } } as never)
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  vi.mocked(readCheckInTimes).mockResolvedValue([])
  vi.mocked(progressUpcomingSessions).mockResolvedValue(undefined)
  state.event = { id: EVENT_ID, seriesId: SERIES_ID, startAt: START_AT, details: DETAILS }
  state.checkIn = null
  state.written = []
  state.insertRows = 1
  state.failInsert = false
  state.failUpdate = false
})

describe('saveCheckInChanges: progression of the upcoming sessions', () => {
  it('runs once, after both writes, with the saved session and no check-in before it', async () => {
    let writtenAtCall: string[] = []
    vi.mocked(progressUpcomingSessions).mockImplementation(async () => {
      writtenAtCall = [...state.written]
    })

    expect(await save()).toEqual({ data: { savedAt: NOW.toISOString(), results: RESULTS } })

    expect(progressUpcomingSessions).toHaveBeenCalledTimes(1)
    expect(progressUpcomingSessions).toHaveBeenCalledWith({
      userId: USER_ID,
      eventId: EVENT_ID,
      seriesId: SERIES_ID,
      startAt: START_AT,
      details: DETAILS,
      routeId: 'main',
      results: RESULTS,
      previous: null,
      now: NOW,
    })
    expect(writtenAtCall).toEqual(['check-in', 'status'])
  })

  it('hands over the check-in as it was saved before this save', async () => {
    state.checkIn = { id: 'ci-1', routeId: 'main', results: EARLIER }

    await save()

    expect(progressUpcomingSessions).toHaveBeenCalledWith(
      expect.objectContaining({
        results: RESULTS,
        previous: { routeId: 'main', results: EARLIER },
      }),
    )
  })

  it('hands over the merged results, not the ones the page sent', async () => {
    state.checkIn = { id: 'ci-1', routeId: 'main', results: EARLIER }

    await save([{ itemId: 'plank', fields: ['note'] }])

    expect(progressUpcomingSessions).toHaveBeenCalledWith(
      expect.objectContaining({
        results: [{ ...EARLIER[0]!, note: NOTE }],
        previous: { routeId: 'main', results: EARLIER },
      }),
    )
  })

  it('hands over the check-in before this one when it was for another route', async () => {
    state.checkIn = { id: 'ci-1', routeId: 'other', results: EARLIER }

    await save()

    expect(progressUpcomingSessions).toHaveBeenCalledWith(
      expect.objectContaining({
        routeId: 'main',
        previous: { routeId: 'other', results: EARLIER },
      }),
    )
  })

  it('does not run for a session with no series', async () => {
    state.event = { ...state.event, seriesId: null }

    expect(await save()).toHaveProperty('data')
    expect(progressUpcomingSessions).not.toHaveBeenCalled()
  })

  it.each([
    ['the check-in write wrote no row', { insertRows: 0 }, CHECK_IN_GONE_ERROR],
    ['the check-in write failed', { failInsert: true }, 'Failed to save check-in'],
    ['the status write failed', { failUpdate: true }, 'Failed to save check-in'],
  ])('does not run when %s', async (_name, failure, error) => {
    Object.assign(state, failure)

    expect(await save()).toEqual({ error })
    expect(progressUpcomingSessions).not.toHaveBeenCalled()
  })

  it('a failure is logged with ids only and never fails the save', async () => {
    vi.mocked(progressUpcomingSessions).mockRejectedValueOnce(new Error('db down'))

    expect(await save()).toEqual({ data: { savedAt: NOW.toISOString(), results: RESULTS } })

    expect(logger.error).toHaveBeenCalledExactlyOnceWith(...PROGRESSION_LOG)
    expect(revalidatePath).toHaveBeenCalledWith(`/sessions/${EVENT_ID}`)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })
})

describe('saveCheckInChanges when the check-in before the save cannot be read', () => {
  it('saves nothing, since what is stored could not be kept', async () => {
    const { db } = await import('@/db')
    const { checkIns } = await import('@/db/schema')
    const select = db.select.bind(db)
    const spy = vi.spyOn(db, 'select').mockImplementation(((fields: never) => ({
      from: (table: never) => {
        if (table === checkIns) throw new Error('db down')
        return (select(fields) as { from: (t: never) => unknown }).from(table)
      },
    })) as never)

    await expect(save()).rejects.toThrow('db down')
    spy.mockRestore()

    expect(state.written).toEqual([])
    expect(progressUpcomingSessions).not.toHaveBeenCalled()
  })

  it('takes earlier results that no longer parse as no check-in before this one', async () => {
    state.checkIn = { id: 'ci-1', routeId: 'main', results: 'not results' }

    await save()

    expect(vi.mocked(progressUpcomingSessions).mock.calls[0]?.[0].previous).toBeNull()
  })
})
