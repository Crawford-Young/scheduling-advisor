import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckInResults, SessionPlan } from '@/lib/schemas/session-plan'

const mockLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockLimit }))
const mockLeftJoin = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ leftJoin: mockLeftJoin }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

const mockReturning = vi.hoisted(() => vi.fn())
const mockOnConflict = vi.hoisted(() => vi.fn().mockReturnValue({ returning: mockReturning }))
const mockValues = vi.hoisted(() => vi.fn().mockReturnValue({ onConflictDoUpdate: mockOnConflict }))
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockValues }))

const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn() },
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate },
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
  eventSeries: {
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    details: 'eventSeries.details',
  },
  checkIns: {
    id: 'checkIns.id',
    userId: 'checkIns.userId',
    eventId: 'checkIns.eventId',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
}))

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { checkIns, events, eventSeries } from '@/db/schema'
import { and, eq } from 'drizzle-orm'
import { saveCheckIn } from './check-ins'

const USER_ID = 'user-1'
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const SERIES_ID = '1c9e2b7a-3d4f-4a5b-8c6d-7e8f9a0b1c2d'
const START_AT = new Date('2026-11-29T17:15:00.000Z')
const NOW = new Date('2026-12-01T09:00:00.000Z')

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

function exerciseBlock(plan: SessionPlan): Record<string, unknown> {
  return { id: 'ex-block', kind: 'exercise', plan }
}

function eventRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    seriesId: SERIES_ID,
    startAt: START_AT,
    eventDetails: [],
    seriesDetails: [exerciseBlock(ONE_ROUTE)],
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
  mockReturning.mockResolvedValue([{ id: 'ci-1' }])
  mockUpdateWhere.mockResolvedValue(undefined)
})

describe('module export shape', () => {
  it('exports only async functions (use server contract)', async () => {
    const mod = await import('./check-ins')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('saveCheckIn — gates, in order', () => {
  it('rejects a caller with no session before anything else', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'Unauthorized',
    })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('rate-limits by the session user before validating', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await saveCheckIn({ eventId: 'not-a-guid' })).toEqual({ error: 'Too many requests' })
    expect(ratelimit.limit).toHaveBeenCalledWith(USER_ID)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('rejects a malformed event id or results before the database', async () => {
    const badId = await saveCheckIn({ eventId: 'not-a-guid', results: DONE_RESULTS })
    expect(badId).toHaveProperty('error')
    expect(typeof (badId as { error: unknown }).error).toBe('object')
    const badResults = await saveCheckIn({
      eventId: EVENT_ID,
      results: [{ itemId: 'goblet', status: 'maybe' }],
    })
    expect(badResults).toHaveProperty('error')
    const extraKey = await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS, userId: 'u2' })
    expect(extraKey).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('loads the event scoped to the caller, with a user-scoped series join', async () => {
    await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS })
    expect(mockFrom).toHaveBeenCalledWith(events)
    expect(mockLeftJoin).toHaveBeenCalledWith(eventSeries, {
      op: 'and',
      args: [
        { op: 'eq', col: events.seriesId, val: eventSeries.id },
        { op: 'eq', col: eventSeries.userId, val: USER_ID },
      ],
    })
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
    expect(await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'Event not found',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('rejects a session with no time, since the weekly measure needs one', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ startAt: null })])
    expect(await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'This session has no time',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })
})

describe('saveCheckIn — matching the plan', () => {
  async function expectRejected(input: Record<string, unknown>, error: string): Promise<void> {
    expect(await saveCheckIn({ eventId: EVENT_ID, ...input })).toEqual({ error })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  }

  it('rejects a check-in for a session with no plan', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ seriesDetails: [] })])
    await expectRejected({ results: DONE_RESULTS }, 'This session has no plan')
  })

  it("prefers the event's own plan over its series'", async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ eventDetails: [exerciseBlock(TWO_ROUTES)] })])
    await expectRejected({ results: DONE_RESULTS }, 'Choose a route')
  })

  it('requires a route when the plan offers more than one', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ seriesDetails: [exerciseBlock(TWO_ROUTES)] })])
    await expectRejected({ results: [{ itemId: 'squat', status: 'done' }] }, 'Choose a route')
  })

  it("rejects a route the plan doesn't have, even with one route", async () => {
    await expectRejected({ routeId: 'other', results: DONE_RESULTS }, 'Unknown route')
  })

  it("rejects an item that isn't on the chosen route", async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ seriesDetails: [exerciseBlock(TWO_ROUTES)] })])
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
    mockLimit.mockResolvedValueOnce([eventRow({ seriesDetails: [exerciseBlock(PER_SIDE)] })])
    await expectRejected(
      { results: [{ itemId: 'lunge', status: 'done', actual: { kind: 'sets', reps: [6, 6] } }] },
      'Lunge needs 4 values',
    )
  })

  it('requires one seconds value per hold, doubled per side', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ seriesDetails: [exerciseBlock(PER_SIDE)] })])
    await expectRejected(
      { results: [{ itemId: 'side', status: 'done', actual: { kind: 'hold', holdSec: [30] } }] },
      'Side plank needs 2 values',
    )
  })

  it('accepts exact per-side counts, and checks counts on circuit parts too', async () => {
    mockLimit.mockResolvedValueOnce([eventRow({ seriesDetails: [exerciseBlock(PER_SIDE)] })])
    expect(
      await saveCheckIn({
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
    ).toEqual({ data: { savedAt: NOW.toISOString() } })
    mockLimit.mockResolvedValueOnce([eventRow({ seriesDetails: [exerciseBlock(PER_SIDE)] })])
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
    const result = await saveCheckIn({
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
    expect(result).toEqual({ data: { savedAt: NOW.toISOString() } })
  })
})

describe('saveCheckIn — the write', () => {
  it('upserts one row per event, copying the series and start time, keeping createdAt', async () => {
    const result = await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS })

    expect(result).toEqual({ data: { savedAt: NOW.toISOString() } })
    expect(mockInsert).toHaveBeenCalledWith(checkIns)
    expect(mockValues).toHaveBeenCalledWith({
      userId: USER_ID,
      eventId: EVENT_ID,
      seriesId: SERIES_ID,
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
      seriesId: SERIES_ID,
      routeId: 'main',
      occurredAt: START_AT,
      results: DONE_RESULTS,
      updatedAt: NOW,
    })
    expect(conflict.set).not.toHaveProperty('createdAt')
    // An existing row is only ever overwritten by its owner.
    expect(conflict.setWhere).toEqual({ op: 'eq', col: checkIns.userId, val: USER_ID })
  })

  it('stores the chosen route of a two-route plan, and a one-off with no series', async () => {
    mockLimit.mockResolvedValueOnce([
      eventRow({ seriesId: null, eventDetails: [exerciseBlock(TWO_ROUTES)] }),
    ])
    await saveCheckIn({
      eventId: EVENT_ID,
      routeId: 'wt',
      results: [{ itemId: 'rdl', status: 'done', actual: { kind: 'intervals', rounds: 3 } }],
    })
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({ routeId: 'wt', seriesId: null }),
    )
  })

  it('marks the event completed when any item is done or partly done', async () => {
    await saveCheckIn({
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
      ],
    })
  })

  it('leaves the event pending when every item was skipped', async () => {
    await saveCheckIn({
      eventId: EVENT_ID,
      results: [
        { itemId: 'goblet', status: 'skipped' },
        { itemId: 'fin', status: 'skipped' },
      ],
    })
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
  })

  it('revalidates the session page, habits and calendar', async () => {
    await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS })
    expect(revalidatePath).toHaveBeenCalledWith(`/sessions/${EVENT_ID}`)
    expect(revalidatePath).toHaveBeenCalledWith('/habits')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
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

  it('fails closed when the upsert writes no row, without touching the event', async () => {
    mockReturning.mockResolvedValueOnce([])
    expect(await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'Failed to save check-in',
    })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('returns an error instead of throwing when a write fails', async () => {
    mockUpdateWhere.mockRejectedValueOnce(new Error('db down'))
    expect(await saveCheckIn({ eventId: EVENT_ID, results: DONE_RESULTS })).toEqual({
      error: 'Failed to save check-in',
    })
    expect(logger.error).toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
