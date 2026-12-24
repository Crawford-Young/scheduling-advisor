import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionPlan } from '@/lib/schemas/session-plan'

const mockLimit = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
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
    fixed: 'events.fixed',
    status: 'events.status',
    details: 'events.details',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
}))
vi.mock('@/server/series-replaced', () => ({
  replacedBySeriesEdit: vi.fn(() => 'replaced-by-series-edit'),
}))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { auth } from '@/auth'
import { events } from '@/db/schema'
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

function makeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    title: 'Strength',
    description: 'Full body',
    startAt: new Date('2026-11-30T17:15:00.000Z'),
    endAt: new Date('2026-11-30T18:08:00.000Z'),
    allDay: false,
    fixed: true,
    status: 'pending',
    details: [exerciseBlock(EVENT_PLAN)],
    replacedBySeriesEdit: true,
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
  mockFrom.mockReturnValue({ where: mockWhere })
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

  it("reads the event's own columns and whether a series change replaces it, never the series' details", async () => {
    await getSessionForEvent(EVENT_ID)

    expect(mockSelect).toHaveBeenCalledWith({
      id: events.id,
      title: events.title,
      description: events.description,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      details: events.details,
      replacedBySeriesEdit: 'replaced-by-series-edit',
    })
  })

  it('returns null when no row is the caller’s', async () => {
    mockLimit.mockResolvedValueOnce([])

    expect(await getSessionForEvent(EVENT_ID)).toBeNull()
  })

  it("returns the display shape field by field, with the event's own plan", async () => {
    const session = await getSessionForEvent(EVENT_ID)

    expect(session).toEqual({
      id: EVENT_ID,
      title: 'Strength',
      description: 'Full body',
      startAt: new Date('2026-11-30T17:15:00.000Z'),
      endAt: new Date('2026-11-30T18:08:00.000Z'),
      allDay: false,
      fixed: true,
      plan: EVENT_PLAN,
      replacedBySeriesEdit: true,
    })
  })

  it("returns a null plan when the event's own details hold no exercise block", async () => {
    mockLimit.mockResolvedValueOnce([makeRow({ details: [] })])

    expect((await getSessionForEvent(EVENT_ID))?.plan).toBeNull()
  })
})
