import { describe, it, expect, vi, beforeEach } from 'vitest'

// cybond-specs#8: planSeriesGeneration stamps the visibility fill fields onto
// every occurrence it plans.

const mockSelectWhere = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

vi.mock('@/db', () => ({ db: { select: mockSelect } }))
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
  or: vi.fn(),
  eq: vi.fn(),
  and: vi.fn(),
  gte: vi.fn(),
  lt: vi.fn(),
  inArray: vi.fn(),
  sql: vi.fn(() => ({ mapWith: vi.fn() })),
}))
vi.mock('@/server/queries/series-family', () => ({ seriesFamilyOf: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
// The series stamp's SQL needs the real `sql`, which the drizzle mock above leaves out (#473).
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: { op: 'seriesStamp' } }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
// The check-in condition (#771) needs the real query builder, which the mocks above leave out.
vi.mock('@/server/check-in-kept', () => ({ hasCheckIn: () => ({ op: 'hasCheckIn' }) }))

import { planSeriesGeneration } from '@/server/generation'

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
    importFrom: null,
    importSkips: null,
    slots: [],
    dayVariants: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as never
}

describe('planSeriesGeneration — sharing fill fields', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    [true, false],
    [false, true],
    [true, true],
    [false, false],
  ])('stamps locationVisible=%s descriptionVisible=%s on every planned row', async (loc, desc) => {
    const { rows } = await planSeriesGeneration(
      seriesRow({ locationVisible: loc, descriptionVisible: desc }),
      new Date('2026-01-05T00:00:00.000Z'),
      undefined,
      { sharingChoices: [] },
    )
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row).toMatchObject({ locationVisible: loc, descriptionVisible: desc })
    }
  })

  it('stamps the series block shared flags onto each occurrence unchanged', async () => {
    const details = [{ id: 'n1', kind: 'note', text: 'x', shared: true }]
    const { rows } = await planSeriesGeneration(
      seriesRow({ locationVisible: false, descriptionVisible: false, details }),
      new Date('2026-01-05T00:00:00.000Z'),
      undefined,
      { sharingChoices: [] },
    )
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row.details).toEqual(details)
  })
})

describe('planSeriesGeneration — fixed fill field (cybond-specs#9)', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([true, false])('stamps fixed=%s on every planned row', async (fixed) => {
    const { rows } = await planSeriesGeneration(
      seriesRow({ fixed }),
      new Date('2026-01-05T00:00:00.000Z'),
      undefined,
      { sharingChoices: [] },
    )
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row).toMatchObject({ fixed })
  })
})
