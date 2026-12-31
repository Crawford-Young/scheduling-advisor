import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { everyChange } from '@/lib/check-in-merge'
import type { CheckInResults, SessionPlan } from '@/lib/schemas/session-plan'

const mockLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockLimit }))
/** The stored check-in, read by event and owner. */
const mockStored = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() =>
  vi.fn((table: { eventId?: string }) =>
    table.eventId === undefined
      ? { where: mockSelectWhere }
      : { where: () => ({ limit: mockStored }) },
  ),
)
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

const mockReturning = vi.hoisted(() => vi.fn())
const mockOnConflict = vi.hoisted(() => vi.fn().mockReturnValue({ returning: mockReturning }))
const mockValues = vi.hoisted(() => vi.fn().mockReturnValue({ onConflictDoUpdate: mockOnConflict }))
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockValues }))

const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

/** One transaction on neon-http: every statement's rows, in order. */
const mockBatch = vi.hoisted(() => vi.fn(async (queries: unknown[]) => Promise.all(queries)))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn() },
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/check-in-entry-days', () => ({
  readCheckInTimes: vi.fn(),
  restampCheckInEntries: vi.fn(),
}))
// Their SQL is pinned in src/server/check-in-writes.test.ts: here each stands for itself.
vi.mock('@/server/check-in-writes', () => ({
  lockSeriesOfEvents: (userId: string, eventIds: readonly string[]) => ({
    op: 'lockSeriesOfEvents',
    userId,
    eventIds,
  }),
  currentSeriesId: (userId: string, eventId: string) => ({
    op: 'currentSeriesId',
    userId,
    eventId,
  }),
}))
// Its own tests: check-ins.progression.test.ts.
vi.mock('@/server/session-progression', () => ({ progressUpcomingSessions: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate, batch: mockBatch },
}))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    startAt: 'events.startAt',
    status: 'events.status',
    details: 'events.details',
    updatedAt: 'events.updatedAt',
  },
  checkIns: {
    id: 'checkIns.id',
    userId: 'checkIns.userId',
    eventId: 'checkIns.eventId',
    routeId: 'checkIns.routeId',
    results: 'checkIns.results',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  sql: Object.assign(
    (parts: readonly string[], ...values: unknown[]) => ({
      op: 'sql',
      text: parts.join('?'),
      values,
    }),
    { raw: (text: string) => ({ op: 'raw', text }) },
  ),
}))

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { reportError } from '@/lib/report-error'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { checkIns, events } from '@/db/schema'
import { and, eq } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { readCheckInTimes, restampCheckInEntries } from '@/server/check-in-entry-days'
import { CHECK_IN_GONE_ERROR } from '@/lib/refusals'
import { saveCheckInChanges } from './check-ins'

const USER_ID = 'user-1'
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const SERIES_ID = '1c9e2b7a-3d4f-4a5b-8c6d-7e8f9a0b1c2d'
const START_AT = new Date('2026-11-29T17:15:00.000Z')
const NOW = new Date('2026-12-01T09:00:00.000Z')
const BEFORE = [{ id: 'ci-1', occurredAt: new Date('2026-11-28T17:15:00.000Z') }]

const ONE_ROUTE: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'goblet',
          name: 'Goblet squat',
          dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 10, restSec: 60, weight: '25 lb' },
          cues: [],
        },
        {
          id: 'fin',
          name: 'Finisher',
          dose: {
            kind: 'circuit',
            rounds: 3,
            parts: [{ id: 'burpee', name: 'Burpee', dose: { kind: 'duration', minutes: 1 } }],
          },
          cues: [],
        },
      ],
    },
  ],
}

const TWO_ROUTES: SessionPlan = {
  routes: [
    {
      id: 'bw',
      name: 'Bodyweight',
      items: [{ id: 'squat', name: 'Air squat', dose: { kind: 'duration', minutes: 2 }, cues: [] }],
    },
    {
      id: 'wt',
      name: 'Weights',
      items: [
        {
          id: 'rdl',
          name: 'RDL',
          dose: { kind: 'intervals', rounds: 3, workSec: 30, restSec: 30 },
          cues: [],
        },
      ],
    },
  ],
}

const PER_SIDE: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'lunge',
          name: 'Lunge',
          dose: { kind: 'sets', sets: 2, repsMin: 6, repsMax: 6, restSec: 0, perSide: true },
          cues: [],
        },
        {
          id: 'side',
          name: 'Side plank',
          dose: { kind: 'hold', holds: 1, holdSec: 30, perSide: true },
          cues: [],
        },
        {
          id: 'circ',
          name: 'Core circuit',
          dose: {
            kind: 'circuit',
            rounds: 2,
            parts: [
              {
                id: 'p',
                name: 'Plank',
                dose: { kind: 'hold', holds: 1, holdSec: 20, perSide: true },
              },
            ],
          },
          cues: [],
        },
      ],
    },
  ],
}

const DONE_RESULTS: CheckInResults = [
  { itemId: 'goblet', status: 'done', actual: { kind: 'sets', reps: [8, 9], weight: '30 lb' } },
  { itemId: 'fin', status: 'partial', actual: { kind: 'circuit', rounds: 2 } },
]

/** A page's save on which every field was set, on the route it opened with. */
function save(input: Record<string, unknown>): ReturnType<typeof saveCheckInChanges> {
  const results = (input.results ?? []) as CheckInResults
  return saveCheckInChanges({ routeChanged: false, changed: everyChange(results), ...input })
}

function exerciseBlock(plan: SessionPlan): Record<string, unknown> {
  return { id: 'ex-block', kind: 'exercise', plan }
}

function eventRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    seriesId: SERIES_ID,
    startAt: START_AT,
    details: [exerciseBlock(ONE_ROUTE)],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.mocked(auth).mockResolvedValue({ user: { id: USER_ID } } as never)
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  mockLimit.mockResolvedValue([eventRow()])
  mockStored.mockResolvedValue([])
  mockReturning.mockResolvedValue([{ id: 'ci-1' }])
  mockUpdateWhere.mockResolvedValue(undefined)
  vi.mocked(readCheckInTimes).mockResolvedValue(BEFORE)
})

describe('module export shape', () => {
  it('exports only async functions (use server contract)', async () => {
    const mod = await import('./check-ins')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('saveCheckInChanges — gates, in order', () => {
  it('rejects a caller with no session before anything else', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await save({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'Unauthorized',
    })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('rate-limits by the session user before validating', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await save({ eventId: 'not-a-guid' })).toEqual({ error: 'Too many requests' })
    expect(ratelimit.limit).toHaveBeenCalledWith(USER_ID)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('fails OPEN when the rate limiter is unreachable: reports it and still saves', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    expect(await save({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      data: { savedAt: NOW.toISOString(), results: DONE_RESULTS },
    })
    expect(mockInsert).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it('rejects a malformed event id or results before the database', async () => {
    const badId = await save({ eventId: 'not-a-guid', results: DONE_RESULTS })
    expect(badId).toHaveProperty('error')
    expect(typeof (badId as { error: unknown }).error).toBe('object')
    const badResults = await save({
      eventId: EVENT_ID,
      results: [{ itemId: 'goblet', status: 'maybe' }],
    })
    expect(badResults).toHaveProperty('error')
    const extraKey = await save({ eventId: EVENT_ID, results: DONE_RESULTS, userId: 'u2' })
    expect(extraKey).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("loads only the caller's own event row, with no series join", async () => {
    await save({ eventId: EVENT_ID, results: DONE_RESULTS })
    expect(mockSelect).toHaveBeenCalledWith({
      id: events.id,
      seriesId: events.seriesId,
      startAt: events.startAt,
      details: events.details,
    })
    expect(mockFrom).toHaveBeenCalledWith(events)
    expect(mockSelectWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: events.id, val: EVENT_ID },
        { op: 'eq', col: events.userId, val: USER_ID },
      ],
    })
    expect(and).toHaveBeenCalled()
    expect(eq).toHaveBeenCalled()
  })

  it("returns Event not found for an event that isn't the caller's", async () => {
    mockLimit.mockResolvedValueOnce([])
    expect(await save({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'Event not found',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('rejects a session with no time, since the weekly measure needs one', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ startAt: null })])
    expect(await save({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'This session has no time',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })
})

describe('saveCheckInChanges — matching the plan', () => {
  async function expectRejected(input: Record<string, unknown>, error: string): Promise<void> {
    expect(await save({ eventId: EVENT_ID, ...input })).toEqual({ error })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  }

  it('rejects a check-in for a session with no plan', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ details: [] })])
    await expectRejected({ results: DONE_RESULTS }, 'This session has no plan')
  })

  it("rejects a check-in once the event's own exercise block was removed", async () => {
    // No series fallback: a removed block must not come back from the series.
    mockLimit.mockResolvedValueOnce([eventRow({ details: [{ id: 'n', kind: 'note', text: 'x' }] })])
    await expectRejected({ results: DONE_RESULTS }, 'This session has no plan')
  })

  it('requires a route when the plan offers more than one', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ details: [exerciseBlock(TWO_ROUTES)] })])
    await expectRejected({ results: [{ itemId: 'squat', status: 'done' }] }, 'Choose a route')
  })

  it("rejects a route the plan doesn't have, even with one route", async () => {
    await expectRejected({ routeId: 'other', results: DONE_RESULTS }, 'Unknown route')
  })

  it("rejects an item that isn't on the chosen route", async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ details: [exerciseBlock(TWO_ROUTES)] })])
    await expectRejected(
      { routeId: 'wt', results: [{ itemId: 'squat', status: 'done' }] },
      'Unknown item: squat',
    )
  })

  it('rejects an empty check-in', async () => {
    await expectRejected({ results: [] }, 'Nothing to check in')
  })

  it("rejects an actual measured in a different kind from the item's dose", async () => {
    await expectRejected(
      {
        results: [{ itemId: 'goblet', status: 'done', actual: { kind: 'hold', holdSec: [30] } }],
      },
      'Goblet squat is measured as sets',
    )
  })

  it("rejects a circuit part that isn't in the circuit, or a part measured in another kind", async () => {
    await expectRejected(
      {
        results: [
          {
            itemId: 'fin',
            status: 'done',
            actual: {
              kind: 'circuit',
              rounds: 3,
              parts: [{ partId: 'jog', actual: { kind: 'duration', minutes: 1 } }],
            },
          },
        ],
      },
      'Unknown part: jog',
    )
    await expectRejected(
      {
        results: [
          {
            itemId: 'fin',
            status: 'done',
            actual: {
              kind: 'circuit',
              rounds: 3,
              parts: [{ partId: 'burpee', actual: { kind: 'intervals', rounds: 2 } }],
            },
          },
        ],
      },
      'Burpee is measured as duration',
    )
  })

  it('requires one reps value per set, and one per side of a per-side set', async () => {
    await expectRejected(
      { results: [{ itemId: 'goblet', status: 'done', actual: { kind: 'sets', reps: [8] } }] },
      'Goblet squat needs 2 values',
    )
    await expectRejected(
      {
        results: [{ itemId: 'goblet', status: 'done', actual: { kind: 'sets', reps: [8, 8, 8] } }],
      },
      'Goblet squat needs 2 values',
    )
    mockLimit.mockResolvedValueOnce([eventRow({ details: [exerciseBlock(PER_SIDE)] })])
    await expectRejected(
      { results: [{ itemId: 'lunge', status: 'done', actual: { kind: 'sets', reps: [6, 6] } }] },
      'Lunge needs 4 values',
    )
  })

  it('requires one seconds value per hold, doubled per side', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ details: [exerciseBlock(PER_SIDE)] })])
    await expectRejected(
      { results: [{ itemId: 'side', status: 'done', actual: { kind: 'hold', holdSec: [30] } }] },
      'Side plank needs 2 values',
    )
  })

  it('accepts exact per-side counts, and checks counts on circuit parts too', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ details: [exerciseBlock(PER_SIDE)] })])
    expect(
      await save({
        eventId: EVENT_ID,
        results: [
          { itemId: 'lunge', status: 'done', actual: { kind: 'sets', reps: [6, 6, 5, 5] } },
          {
            itemId: 'side',
            status: 'done',
            actual: { kind: 'hold', holdSec: [30, 28], weight: '10 lb' },
          },
          {
            itemId: 'circ',
            status: 'done',
            actual: {
              kind: 'circuit',
              rounds: 2,
              parts: [{ partId: 'p', actual: { kind: 'hold', holdSec: [20, 20] } }],
            },
          },
        ],
      }),
    ).toHaveProperty('data')
    mockLimit.mockResolvedValueOnce([eventRow({ details: [exerciseBlock(PER_SIDE)] })])
    mockInsert.mockClear()
    mockUpdate.mockClear()
    await expectRejected(
      {
        results: [
          {
            itemId: 'circ',
            status: 'done',
            actual: {
              kind: 'circuit',
              rounds: 2,
              parts: [{ partId: 'p', actual: { kind: 'hold', holdSec: [20] } }],
            },
          },
        ],
      },
      'Plank needs 2 values',
    )
  })

  it('accepts matching circuit parts and results with no actual', async () => {
    const result = await save({
      eventId: EVENT_ID,
      results: [
        { itemId: 'goblet', status: 'skipped' },
        {
          itemId: 'fin',
          status: 'done',
          actual: {
            kind: 'circuit',
            rounds: 3,
            parts: [{ partId: 'burpee', actual: { kind: 'duration', minutes: 1 } }],
          },
        },
      ],
    })
    expect(result).toHaveProperty('data')
  })
})

describe('saveCheckInChanges — per-side circuit parts', () => {
  // The rule: a part records two values per set or hold when EITHER the part
  // OR its circuit is per side (a per-side circuit runs every part on each side).
  const COMBOS = [
    { circuitPerSide: false, partPerSide: false, expected: 2, other: 4 },
    { circuitPerSide: false, partPerSide: true, expected: 4, other: 2 },
    { circuitPerSide: true, partPerSide: false, expected: 4, other: 2 },
    { circuitPerSide: true, partPerSide: true, expected: 4, other: 2 },
  ] as const

  function circuitPlan(circuitPerSide: boolean, partPerSide: boolean): SessionPlan {
    return {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [
            {
              id: 'circ',
              name: 'Circuit',
              dose: {
                kind: 'circuit',
                rounds: 2,
                perSide: circuitPerSide,
                parts: [
                  {
                    id: 'row',
                    name: 'Row',
                    dose: {
                      kind: 'sets',
                      sets: 2,
                      repsMin: 8,
                      repsMax: 8,
                      restSec: 0,
                      perSide: partPerSide,
                    },
                  },
                  {
                    id: 'hang',
                    name: 'Hang',
                    dose: { kind: 'hold', holds: 2, holdSec: 20, perSide: partPerSide },
                  },
                ],
              },
              cues: [],
            },
          ],
        },
      ],
    }
  }

  function partsInput(count: number, which: 'row' | 'hang'): Record<string, unknown> {
    const values = Array<number>(count).fill(5)
    const actual =
      which === 'row' ? { kind: 'sets', reps: values } : { kind: 'hold', holdSec: values }
    return {
      eventId: EVENT_ID,
      results: [
        {
          itemId: 'circ',
          status: 'done',
          actual: { kind: 'circuit', rounds: 2, parts: [{ partId: which, actual }] },
        },
      ],
    }
  }

  it.each(COMBOS)(
    'circuit perSide $circuitPerSide, part perSide $partPerSide: needs $expected values',
    async ({ circuitPerSide, partPerSide, expected, other }) => {
      for (const which of ['row', 'hang'] as const) {
        const details = [exerciseBlock(circuitPlan(circuitPerSide, partPerSide))]
        mockLimit.mockResolvedValueOnce([eventRow({ details })])
        expect(await save(partsInput(expected, which))).toHaveProperty('data')
        mockLimit.mockResolvedValueOnce([eventRow({ details })])
        const name = which === 'row' ? 'Row' : 'Hang'
        expect(await save(partsInput(other, which))).toEqual({
          error: `${name} needs ${expected} values`,
        })
      }
    },
  )
})

describe('saveCheckInChanges — a stored plan with a bad diagram', () => {
  it('still resolves the plan (minus the diagram) and saves the check-in', async () => {
    const plan = structuredClone(ONE_ROUTE) as unknown as {
      routes: { items: Record<string, unknown>[] }[]
    }
    plan.routes[0]!.items[0]!.diagram = { shapes: [{ kind: 'blob' }] }
    mockLimit.mockResolvedValueOnce([
      eventRow({ details: [{ ...exerciseBlock(ONE_ROUTE), plan }] }),
    ])
    expect(await save({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      data: { savedAt: NOW.toISOString(), results: DONE_RESULTS },
    })
    expect(mockInsert).toHaveBeenCalledTimes(1)
  })
})

describe('saveCheckInChanges — the write', () => {
  it('upserts one row per event, copying the series it is in then and its start time, keeping createdAt', async () => {
    const result = await save({ eventId: EVENT_ID, results: DONE_RESULTS })

    expect(result).toEqual({ data: { savedAt: NOW.toISOString(), results: DONE_RESULTS } })
    expect(mockInsert).toHaveBeenCalledWith(checkIns)
    expect(mockValues).toHaveBeenCalledWith({
      userId: USER_ID,
      eventId: EVENT_ID,
      // The event's own series as the insert finds it, never the id read before.
      seriesId: { op: 'currentSeriesId', userId: USER_ID, eventId: EVENT_ID },
      // One route: the route taken is that route.
      routeId: 'main',
      occurredAt: START_AT,
      results: DONE_RESULTS,
      createdAt: NOW,
      updatedAt: NOW,
    })
    const conflict = mockOnConflict.mock.calls[0]![0] as Record<string, unknown>
    expect(conflict.target).toBe(checkIns.eventId)
    expect(conflict.set).toEqual({
      seriesId: { op: 'raw', text: 'excluded.series_id' },
      routeId: 'main',
      occurredAt: START_AT,
      results: DONE_RESULTS,
      updatedAt: NOW,
    })
    expect(conflict.set).not.toHaveProperty('createdAt')
    // None was read, so one stored since then is not written over.
    expect(conflict.setWhere).toEqual({ op: 'sql', text: 'false', values: [] })
  })

  it("sends one batch: the lock on the event's series, then the check-in", async () => {
    const written = Promise.resolve([{ id: 'ci-1' }])
    mockReturning.mockReturnValueOnce(written)

    await save({ eventId: EVENT_ID, results: DONE_RESULTS })

    expect(mockBatch).toHaveBeenCalledTimes(1)
    const [lock, insert, ...rest] = mockBatch.mock.calls[0]![0]
    expect(lock).toEqual({ op: 'lockSeriesOfEvents', userId: USER_ID, eventIds: [EVENT_ID] })
    expect(insert).toBe(written)
    expect(rest).toEqual([])
  })

  it('stores the chosen route of a two-route plan, and a one-off with no series', async () => {
    mockLimit.mockResolvedValueOnce([
      eventRow({ seriesId: null, details: [exerciseBlock(TWO_ROUTES)] }),
    ])
    await save({
      eventId: EVENT_ID,
      routeId: 'wt',
      results: [{ itemId: 'rdl', status: 'done', actual: { kind: 'intervals', rounds: 3 } }],
    })
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({
        routeId: 'wt',
        // Null for a one-off: src/server/check-in-writes.ts.
        seriesId: { op: 'currentSeriesId', userId: USER_ID, eventId: EVENT_ID },
      }),
    )
  })

  it('marks the event completed when any item is done or partly done', async () => {
    await save({
      eventId: EVENT_ID,
      results: [
        { itemId: 'goblet', status: 'skipped' },
        { itemId: 'fin', status: 'partial', actual: { kind: 'circuit', rounds: 1 } },
      ],
    })
    expect(mockUpdate).toHaveBeenCalledWith(events)
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'completed', updatedAt: NOW })
    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: events.id, val: EVENT_ID },
        { op: 'eq', col: events.userId, val: USER_ID },
        // Only while the check-in still holds these results.
        expect.objectContaining({ op: 'sql', values: expect.arrayContaining([EVENT_ID]) }),
      ],
    })
  })

  it('leaves the event pending when every item was skipped', async () => {
    await save({
      eventId: EVENT_ID,
      results: [
        { itemId: 'goblet', status: 'skipped' },
        { itemId: 'fin', status: 'skipped' },
      ],
    })
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
  })

  it('revalidates the session page, events and calendar', async () => {
    await save({ eventId: EVENT_ID, results: DONE_RESULTS })
    expect(revalidatePath).toHaveBeenCalledWith(`/sessions/${EVENT_ID}`)
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })

  it('reads the check-in’s old time before the save, then moves the values on it (#249)', async () => {
    await save({ eventId: EVENT_ID, results: DONE_RESULTS })
    expect(readCheckInTimes).toHaveBeenCalledWith(USER_ID, [EVENT_ID])
    expect(vi.mocked(readCheckInTimes).mock.invocationCallOrder[0]).toBeLessThan(
      mockInsert.mock.invocationCallOrder[0]!,
    )
    expect(restampCheckInEntries).toHaveBeenCalledWith(USER_ID, BEFORE)
  })

  it('imports nothing that can reach a model (no AI call on this path)', () => {
    const source = readFileSync(join(__dirname, 'check-ins.ts'), 'utf8')
    const imports = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
    expect(imports.length).toBeGreaterThan(0)
    for (const specifier of imports) {
      expect(specifier).not.toMatch(
        /^(ai$|ai\/|@ai-sdk\/|@anthropic-ai\/|@\/lib\/ai$|@\/lib\/chat)/,
      )
    }
  })

  it('is refused when the upsert never writes a row, without touching the event', async () => {
    mockReturning.mockResolvedValue([])
    expect(await save({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: CHECK_IN_GONE_ERROR,
    })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
    expect(restampCheckInEntries).not.toHaveBeenCalled()
    expect(mockInsert).toHaveBeenCalledTimes(3)
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { userId: USER_ID, eventId: EVENT_ID, errorName: 'Error' },
      'saveCheckInChanges failed: the check-in kept changing',
    )
  })

  it('returns an error instead of throwing when a write fails', async () => {
    mockUpdateWhere.mockRejectedValueOnce(new Error('db down'))
    expect(await save({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'Failed to save check-in',
    })
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { userId: USER_ID, eventId: EVENT_ID, errorName: 'Error' },
      'saveCheckInChanges failed',
    )
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('logs a failed query by the name of the driver’s error, never its statement or values', async () => {
    const driver = Object.assign(new Error('value too long: my note'), { name: 'NeonDbError' })
    mockUpdateWhere.mockRejectedValueOnce(
      new DrizzleQueryError('update "events" set "status" = $1', ['my note'], driver),
    )
    await save({ eventId: EVENT_ID, results: DONE_RESULTS })
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      [
        { userId: USER_ID, eventId: EVENT_ID, errorName: 'NeonDbError' },
        'saveCheckInChanges failed',
      ],
    ])
  })

  it('still moves the goal values when the status update fails after the check-in wrote (#249)', async () => {
    mockUpdateWhere.mockRejectedValueOnce(new Error('db down'))
    expect(await save({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'Failed to save check-in',
    })
    expect(restampCheckInEntries).toHaveBeenCalledWith(USER_ID, BEFORE)
  })
})

describe('saveCheckInChanges — over a stored check-in', () => {
  const NEWER: CheckInResults = [
    { itemId: 'goblet', status: 'done', actual: { kind: 'sets', reps: [6, 7], weight: '35 lb' } },
    { itemId: 'fin', status: 'skipped' },
  ]
  const noteOnGoblet = {
    eventId: EVENT_ID,
    results: [{ ...DONE_RESULTS[0]!, note: 'Heavy' }, DONE_RESULTS[1]!],
    changed: [{ itemId: 'goblet', fields: ['note'] }],
  }
  const MERGED = [{ ...NEWER[0]!, note: 'Heavy' }, NEWER[1]!]

  it('writes the named field alone, over the check-in it was worked out from', async () => {
    mockStored.mockResolvedValue([{ routeId: 'main', results: NEWER }])
    expect(await save(noteOnGoblet)).toEqual({
      data: { savedAt: NOW.toISOString(), results: MERGED },
    })
    const conflict = mockOnConflict.mock.calls[0]![0] as Record<string, unknown>
    expect(conflict.set).toMatchObject({ results: MERGED })
    expect(conflict.setWhere).toEqual({
      op: 'and',
      args: [
        { op: 'eq', col: checkIns.userId, val: USER_ID },
        expect.objectContaining({ values: [checkIns.routeId, 'main'] }),
        expect.objectContaining({ values: [checkIns.results, JSON.stringify(NEWER)] }),
      ],
    })
  })

  it('works itself out again when another save lands in between', async () => {
    mockStored.mockResolvedValueOnce([])
    mockStored.mockResolvedValueOnce([{ routeId: 'main', results: NEWER }])
    mockReturning.mockResolvedValueOnce([])
    expect(await save(noteOnGoblet)).toMatchObject({ data: { results: MERGED } })
    expect(mockInsert).toHaveBeenCalledTimes(2)
  })

  it('reads a stored check-in with no route as one on the first route', async () => {
    mockStored.mockResolvedValue([{ routeId: null, results: NEWER }])
    expect(await save(noteOnGoblet)).toMatchObject({ data: { results: MERGED } })
  })

  it('refuses over another route, unless the person chose this one', async () => {
    const results = [{ itemId: 'rdl', status: 'skipped' }]
    const onWeights = { eventId: EVENT_ID, routeId: 'wt', results, changed: [] }
    mockLimit.mockResolvedValue([eventRow({ details: [exerciseBlock(TWO_ROUTES)] })])
    mockStored.mockResolvedValue([
      { routeId: 'bw', results: [{ itemId: 'squat', status: 'done' }] },
    ])
    expect(await save(onWeights)).toEqual({ error: CHECK_IN_GONE_ERROR })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(await save({ ...onWeights, routeChanged: true })).toMatchObject({ data: { results } })
  })

  it('replaces a check-in on a route the plan no longer has', async () => {
    mockStored.mockResolvedValue([{ routeId: 'gone', results: NEWER }])
    expect(await save(noteOnGoblet)).toMatchObject({ data: { results: noteOnGoblet.results } })
  })

  it.each([
    ['changed left out', { changed: undefined }],
    ['routeChanged left out', { routeChanged: undefined }],
    ['a field no item has', { changed: [{ itemId: 'goblet', fields: ['userId'] }] }],
  ])('refuses a save with %s', async (_label, over) => {
    expect(await save({ ...noteOnGoblet, ...over })).toHaveProperty('error.fieldErrors')
    expect(mockSelect).not.toHaveBeenCalled()
  })
})
