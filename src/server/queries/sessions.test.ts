import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionPlan } from '@/lib/schemas/session-plan'

const mockLimit = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
const mockLeftJoin = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    title: 'events.title',
    description: 'events.description',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    allDay: 'events.allDay',
    status: 'events.status',
    details: 'events.details',
  },
  eventSeries: {
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    details: 'eventSeries.details',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
}))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { auth } from '@/auth'
import { events, eventSeries } from '@/db/schema'
import { getSessionForEvent } from './sessions'

function exerciseBlock(plan: SessionPlan): Record<string, unknown> {
  return { id: 'ex-block', kind: 'exercise', plan }
}

const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'

const EVENT_PLAN: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [{ id: 'a', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }],
    },
  ],
}

const SERIES_PLAN: SessionPlan = {
  routes: [
    {
      id: 'yoga',
      name: 'Yoga',
      items: [{ id: 'p', name: 'Pigeon', dose: { kind: 'hold', holds: 1, holdSec: 60 }, cues: [] }],
    },
  ],
}

function makeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    title: 'Strength',
    description: 'Full body',
    startAt: new Date('2026-11-30T17:15:00.000Z'),
    endAt: new Date('2026-11-30T18:08:00.000Z'),
    allDay: false,
    status: 'pending',
    eventDetails: [exerciseBlock(EVENT_PLAN)],
    seriesDetails: [exerciseBlock(SERIES_PLAN)],
    // A column the display shape must never carry through.
    userId: 'user-1',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: 'user-1' } } as never)
  mockLimit.mockResolvedValue([makeRow()])
  mockWhere.mockReturnValue({ limit: mockLimit })
  mockLeftJoin.mockReturnValue({ where: mockWhere })
  mockFrom.mockReturnValue({ leftJoin: mockLeftJoin })
  mockSelect.mockReturnValue({ from: mockFrom })
})

describe('getSessionForEvent', () => {
  it('returns null when unauthenticated, without querying', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    expect(await getSessionForEvent(EVENT_ID)).toBeNull()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('returns null for a malformed id, without querying', async () => {
    expect(await getSessionForEvent('not-a-uuid')).toBeNull()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('scopes the read to the event id AND the session user', async () => {
    await getSessionForEvent(EVENT_ID)

    expect(mockFrom).toHaveBeenCalledWith(events)
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: events.id, val: EVENT_ID },
        { op: 'eq', col: events.userId, val: 'user-1' },
      ],
    })
    expect(mockLimit).toHaveBeenCalledWith(1)
  })

  it("left-joins the event's own series, owned by the same user", async () => {
    await getSessionForEvent(EVENT_ID)

    expect(mockLeftJoin).toHaveBeenCalledWith(eventSeries, {
      op: 'and',
      args: [
        { op: 'eq', col: events.seriesId, val: eventSeries.id },
        { op: 'eq', col: eventSeries.userId, val: 'user-1' },
      ],
    })
  })

  it('returns null when no row is the caller’s', async () => {
    mockLimit.mockResolvedValueOnce([])

    expect(await getSessionForEvent(EVENT_ID)).toBeNull()
  })

  it('returns the display shape field by field, preferring the event plan', async () => {
    const session = await getSessionForEvent(EVENT_ID)

    expect(session).toEqual({
      id: EVENT_ID,
      title: 'Strength',
      description: 'Full body',
      startAt: new Date('2026-11-30T17:15:00.000Z'),
      endAt: new Date('2026-11-30T18:08:00.000Z'),
      allDay: false,
      plan: EVENT_PLAN,
    })
  })

  it('falls back to the series plan when the event has none', async () => {
    mockLimit.mockResolvedValueOnce([makeRow({ eventDetails: [] })])

    expect((await getSessionForEvent(EVENT_ID))?.plan).toEqual(SERIES_PLAN)
  })

  it('returns a null plan when neither has one', async () => {
    mockLimit.mockResolvedValueOnce([makeRow({ eventDetails: [], seriesDetails: [] })])

    expect((await getSessionForEvent(EVENT_ID))?.plan).toBeNull()
  })
})
