import { describe, it, expect, vi, beforeEach } from 'vitest'

// cybond-specs#8: generateEventsForSeries stamps the visibility fill fields
// onto every inserted occurrence.

const mockSelectWhere = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))
const mockInsertValues = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockInsertValues }))
const mockUpdateWhere = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

vi.mock('@/db', () => ({ db: { select: mockSelect, insert: mockInsert, update: mockUpdate } }))
vi.mock('@/db/schema', () => ({
  eventSeries: { id: 'eventSeries.id', userId: 'eventSeries.userId' },
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    status: 'events.status',
    startAt: 'events.startAt',
  },
}))
vi.mock('drizzle-orm', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  gte: vi.fn(),
  lt: vi.fn(),
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
// The series stamp's SQL needs the real `sql`, which the drizzle mock above leaves out (#473).
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: { op: 'seriesStamp' } }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { generateEventsForSeries } from '@/server/generation'

function seriesRow(overrides: Record<string, unknown>): never {
  return {
    id: 'series-1',
    userId: 'user-123',
    title: 'Gym',
    description: 'Legs',
    location: 'Home',
    color: null,
    visibility: 'friends',
    tracked: false,
    weeklyTarget: null,
    details: [],
    freq: 'weekly',
    weekdays: [1],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 600,
    durationMin: 60,
    timeZone: null,
    until: null,
    generatedThrough: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as never
}

describe('generateEventsForSeries — sharing fill fields', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    [true, false],
    [false, true],
    [true, true],
    [false, false],
  ])('stamps locationVisible=%s descriptionVisible=%s on every inserted row', async (loc, desc) => {
    await generateEventsForSeries(
      seriesRow({ locationVisible: loc, descriptionVisible: desc }),
      new Date('2026-01-05T00:00:00.000Z'),
    )
    const rows = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row).toMatchObject({ locationVisible: loc, descriptionVisible: desc })
    }
  })

  it('stamps the series block shared flags onto each occurrence unchanged', async () => {
    const details = [{ id: 'n1', kind: 'note', text: 'x', shared: true }]
    await generateEventsForSeries(
      seriesRow({ locationVisible: false, descriptionVisible: false, details }),
      new Date('2026-01-05T00:00:00.000Z'),
    )
    const rows = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    for (const row of rows) expect(row.details).toEqual(details)
  })
})

describe('generateEventsForSeries — fixed fill field (cybond-specs#9)', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([true, false])('stamps fixed=%s on every inserted row', async (fixed) => {
    await generateEventsForSeries(seriesRow({ fixed }), new Date('2026-01-05T00:00:00.000Z'))
    const rows = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row).toMatchObject({ fixed })
  })
})
