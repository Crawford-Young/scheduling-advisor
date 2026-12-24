import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockSelectWhere = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

const mockInsertValues = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockInsertValues }))

const mockUpdateWhere = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

vi.mock('@/db', () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate },
}))

vi.mock('@/db/schema', () => ({
  eventSeries: { id: 'eventSeries.id', userId: 'eventSeries.userId' },
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    status: 'events.status',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    allDay: 'events.allDay',
    fixed: 'events.fixed',
  },
}))

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  and: vi.fn((...conds: unknown[]) => ({ op: 'and', conds })),
  or: vi.fn((...conds: unknown[]) => ({ op: 'or', conds })),
  gte: vi.fn((col: unknown, val: unknown) => ({ op: 'gte', col, val })),
  lt: vi.fn((col: unknown, val: unknown) => ({ op: 'lt', col, val })),
  isNotNull: vi.fn((col: unknown) => ({ op: 'isNotNull', col })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
  sql: vi.fn((strings: TemplateStringsArray, ...params: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    params,
  })),
}))
// A series' family (cybond-specs#57): its SQL is pinned in its own test.
vi.mock('@/server/queries/series-family', () => ({
  seriesFamilyOf: (ids: readonly string[], userId: string) => ({ op: 'family', ids, userId }),
  outerSeriesFamily: (userId: string) => ({ op: 'outerFamily', userId }),
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: { op: 'seriesStamp' } }))

// The sweep's one conditional write for all its series (#386, cybond-specs#53);
// its SQL is pinned in src/server/guarded-generation.sql.test.ts. Here it claims
// every series unless a test says the series changed since the sweep read it.
const mockWriteGuarded = vi.hoisted(() => vi.fn())
vi.mock('@/server/guarded-generation', () => ({ writeGuardedGenerations: mockWriteGuarded }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

const mockImportedSkipSlots = vi.hoisted(() => vi.fn().mockResolvedValue(new Map()))
const mockKeptInstanceStarts = vi.hoisted(() => vi.fn().mockResolvedValue(new Map()))
vi.mock('@/server/google-import/skip-slots', () => ({
  importedSkipSlots: mockImportedSkipSlots,
  importedFixedRows: vi.fn(async () => []),
  importedAllDaySpans: vi.fn(async () => new Map()),
  keptInstanceStarts: mockKeptInstanceStarts,
}))
// The check-in condition is pinned as text in its own test (src/server/check-in-kept.test.ts).
vi.mock('@/server/check-in-kept', () => ({ hasCheckIn: () => 'hasCheckIn' }))

import { generateEvents, planSeriesGeneration, refillHeldDays } from '@/server/generation'
import { localDayKeys, resolveGenerationWindow } from '@/lib/series-generation'
import { reportMessage } from '@/lib/report-error'
import { logger } from '@/lib/logger'
import { events, eventSeries } from '@/db/schema'
import { and, eq, gte, inArray, isNotNull, lt, or } from 'drizzle-orm'
import { seriesFamilyOf } from '@/server/queries/series-family'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { DayVariant, SeriesSlot } from '@/lib/schemas/series-variants'

interface SeriesRow {
  id: string
  userId: string
  title: string
  description: string | null
  location: string | null
  color: string | null
  readonly visibility: 'public' | 'busy' | 'private'
  locationVisible: boolean
  descriptionVisible: boolean
  tracked: boolean
  weeklyTarget: number | null
  fixed: boolean
  remindMinutesBefore: number | null
  usesGear: boolean
  details: readonly DetailBlock[]
  freq: 'daily' | 'weekly' | 'monthly' | 'yearly'
  weekdays: readonly number[] | null
  dayOfMonth: number | null
  nthOrdinal: number | null
  nthWeekday: number | null
  month: number | null
  startMinutes: number
  durationMin: number
  timeZone: string | null
  until: Date | null
  startsAt: Date | null
  generatedThrough: Date | null
  importOffsetMin: number
  dayVariants: readonly DayVariant[]
  mergedIntoId: string | null
  slots: readonly SeriesSlot[]
  createdAt: Date
  updatedAt: Date
}

function makeSeriesRow(overrides: Partial<SeriesRow> = {}): SeriesRow {
  return {
    id: 'series-1',
    userId: 'user-123',
    title: 'Gym',
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    remindMinutesBefore: null,
    usesGear: false,
    details: [],
    freq: 'weekly',
    weekdays: [1], // Monday
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 600, // 10:00
    durationMin: 60,
    timeZone: null,
    until: null,
    startsAt: null,
    generatedThrough: null,
    importOffsetMin: 0,
    dayVariants: [],
    mergedIntoId: null,
    slots: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

// What a create or a rule edit inserts and the mark it stores (#375: both write
// the plan in their own batch, so the plan alone answers for the rows).
/**
 * The rows a series plans against: its own and those of every series merged
 * into it (cybond-specs#57), the user's own.
 */
const SERIES_1_FAMILY = {
  op: 'inArray',
  col: 'events.seriesId',
  val: { op: 'family', ids: ['series-1'], userId: 'user-123' },
}

describe('planSeriesGeneration — rows and mark', () => {
  beforeEach(() => vi.clearAllMocks())

  it('plans seeds stamped with seriesId/status/visibility and advances generatedThrough', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const series = makeSeriesRow({ id: 'series-1', visibility: 'public' })

    const plan = await planSeriesGeneration(series, now)

    expect(plan.rows.length).toBeGreaterThan(0)
    const plannedRows = plan.rows
    expect(plannedRows[0]).toMatchObject({
      userId: 'user-123',
      seriesId: 'series-1',
      status: 'pending',
      title: 'Gym',
      visibility: 'public',
    })
    expect(plannedRows[0]).not.toHaveProperty('activityId')
    expect(plan.generatedThrough).toEqual(new Date('2026-03-02T00:00:00.000Z'))
  })

  it.each(['public', 'busy', 'private'] as const)(
    'stamps every planned seed with the series visibility "%s"',
    async (visibility) => {
      const now = new Date('2026-01-05T00:00:00.000Z') // Monday
      const series = makeSeriesRow({ id: 'series-1', visibility })

      const plan = await planSeriesGeneration(series, now)

      const plannedRows = plan.rows
      expect(plannedRows.length).toBeGreaterThan(0)
      for (const row of plannedRows) {
        expect(row.visibility).toBe(visibility)
      }
    },
  )

  it('stamps every planned seed with the series tracked/weeklyTarget/details fill fields', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const sessionPlan: SessionPlan = {
      routes: [
        {
          id: 'r1',
          name: 'Run',
          items: [
            { id: 'i1', name: 'Easy run', dose: { kind: 'duration', minutes: 30 }, cues: [] },
          ],
        },
      ],
    }
    const details: DetailBlock[] = [
      { id: 'ex1', kind: 'exercise', plan: sessionPlan, shared: false },
    ]
    const series = makeSeriesRow({ id: 'series-1', tracked: true, weeklyTarget: 2, details })

    const plan = await planSeriesGeneration(series, now)

    const plannedRows = plan.rows
    expect(plannedRows.length).toBeGreaterThan(0)
    for (const row of plannedRows) {
      expect(row).toMatchObject({ tracked: true, weeklyTarget: 2, details })
    }
  })

  it('stamps [] for invalid stored series details, reporting once per series, not per seed', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const invalid = [{ id: 'x', kind: 'mystery' }] as unknown as DetailBlock[]
    const series = makeSeriesRow({ id: 'series-1', details: invalid })

    const plan = await planSeriesGeneration(series, now)

    const plannedRows = plan.rows
    expect(plannedRows.length).toBeGreaterThan(1)
    for (const row of plannedRows) expect(row.details).toEqual([])
    expect(reportMessage).toHaveBeenCalledTimes(1)
    expect(reportMessage).toHaveBeenCalledWith(expect.stringContaining('series'))
  })

  it('stamps a day variant’s own details on its weekday, else the series’', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const own: DetailBlock[] = [{ id: 'n1', kind: 'note', text: 'Legs day', shared: false }]
    // Unlike any other test's list: a stored list is reported once per content.
    const invalid = [{ id: 'v', kind: 'variant-mystery' }] as unknown as DetailBlock[]
    const series = makeSeriesRow({
      weekdays: [1, 3], // Monday, Wednesday
      details: own,
      // Monday's variant has no list of its own: it takes the series'.
      dayVariants: [
        { weekday: 1, title: 'Gym, Monday' },
        { weekday: 3, details: invalid },
      ],
    })

    const plan = await planSeriesGeneration(series, now)

    const byWeekday = (weekday: number) =>
      plan.rows.filter((row) => row.startAt!.getUTCDay() === weekday)
    expect(byWeekday(1).length).toBeGreaterThan(0)
    expect(byWeekday(3).length).toBeGreaterThan(1)
    for (const row of byWeekday(1)) expect(row.details).toEqual(own)
    for (const row of byWeekday(3)) expect(row.details).toEqual([])
    expect(reportMessage).toHaveBeenCalledTimes(1)
  })

  it('stamps a marked series’ plan without its marks, base and weekday alike', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const listOf = (minutes: number, marks: object = {}): DetailBlock[] => [
      {
        id: 'ex1',
        kind: 'exercise',
        shared: false,
        plan: {
          routes: [
            {
              id: 'r1',
              name: 'Run',
              items: [
                {
                  id: 'i1',
                  name: 'Easy run',
                  dose: { kind: 'duration', minutes },
                  cues: [],
                  ...marks,
                },
              ],
            },
          ],
        },
      },
    ]
    const series = makeSeriesRow({
      weekdays: [1, 3], // Monday, Wednesday
      details: listOf(30, { edited: true }),
      dayVariants: [{ weekday: 3, details: listOf(20, { edited: true }) }],
    })

    const plan = await planSeriesGeneration(series, now)

    expect(plan.rows.length).toBeGreaterThan(1)
    for (const row of plan.rows) {
      const minutes = row.startAt!.getUTCDay() === 3 ? 20 : 30
      expect(row.details).toStrictEqual(listOf(minutes))
    }
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('stamps [] for a pre-migration series with null details, reporting nothing', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const series = makeSeriesRow({ details: null as unknown as DetailBlock[] })

    const plan = await planSeriesGeneration(series, now)

    const plannedRows = plan.rows
    for (const row of plannedRows) expect(row.details).toEqual([])
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('stamps untracked defaults when the series is not tracked', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const series = makeSeriesRow({ id: 'series-1' })

    const plan = await planSeriesGeneration(series, now)

    const plannedRows = plan.rows
    expect(plannedRows[0]).toMatchObject({ tracked: false, weeklyTarget: null, details: [] })
  })

  it('stamps every planned seed with the series reminder lead time, unsent', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const series = makeSeriesRow({ id: 'series-1', remindMinutesBefore: 10 })

    const plan = await planSeriesGeneration(series, now)

    const plannedRows = plan.rows
    expect(plannedRows.length).toBeGreaterThan(0)
    for (const row of plannedRows) {
      expect(row.remindMinutesBefore).toBe(10)
      expect(row).not.toHaveProperty('reminderSentAt')
    }
  })

  it('stamps no reminder when the series has none', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const plan = await planSeriesGeneration(makeSeriesRow({ id: 'series-1' }), now)

    const plannedRows = plan.rows
    expect(plannedRows[0]).toMatchObject({ remindMinutesBefore: null })
  })

  it('advances the mark even when zero seeds are due', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z')
    const series = makeSeriesRow({
      // generatedThrough already at the window end — nothing new is due.
      generatedThrough: new Date('2026-03-02T00:00:00.000Z'),
    })

    const plan = await planSeriesGeneration(series, now)

    expect(plan.rows).toHaveLength(0)
    expect(plan.generatedThrough).toEqual(new Date('2026-03-02T00:00:00.000Z'))
  })

  it('dedupes against an existing pending event matching seriesId, ignoring null-startAt rows', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const series = makeSeriesRow({ id: 'series-1' })
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-05T10:00:00.000Z') },
      { startAt: null },
    ])

    const plan = await planSeriesGeneration(series, now)

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    expect(starts).not.toContain('2026-01-05T10:00:00.000Z')
    expect(starts.length).toBeGreaterThan(0)
  })

  it('dedupes on seriesId alone (the 0021-transition activityId belt is retired)', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    await planSeriesGeneration(makeSeriesRow({ id: 'series-1' }), now)

    const dedupe = vi.mocked(and).mock.calls[0]!
    expect(dedupe).toContainEqual(SERIES_1_FAMILY)
    expect(vi.mocked(eq).mock.calls.some(([col]) => String(col) === 'events.activityId')).toBe(
      false,
    )
  })

  it('does not resurrect a deleted occurrence once the high-water mark has passed it', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const series = makeSeriesRow({
      // Mark already covers the first Monday slot — even though no pending
      // event exists for it (it was deleted), it must not regenerate.
      generatedThrough: new Date('2026-01-05T10:00:00.000Z'),
    })
    mockSelectWhere.mockResolvedValueOnce([])

    const plan = await planSeriesGeneration(series, now)

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    expect(starts).not.toContain('2026-01-05T10:00:00.000Z')
  })

  it('with skipFixedDays, leaves alone a day that holds a fixed occurrence of the series (#285)', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    // The rule moved to 10:00; a fixed occurrence stayed on Monday the 12th at 09:00.
    const series = makeSeriesRow({ id: 'series-1' })
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-12T09:00:00.000Z'), fixed: true },
      // One that is not fixed holds only its own instant, as before.
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: false },
    ])

    const plan = await planSeriesGeneration(series, now, undefined, { skipFixedDays: true })

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    expect(starts).toContain('2026-01-05T10:00:00.000Z')
    expect(starts).not.toContain('2026-01-12T10:00:00.000Z')
    expect(starts).toContain('2026-01-19T10:00:00.000Z')
    expect(mockSelect).toHaveBeenCalledWith({
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      status: events.status,
      checkedIn: 'hasCheckIn',
    })
  })

  it('with skipFixedDays, an all-day fixed occurrence set in another zone holds its own span (#291)', async () => {
    const now = new Date('2026-01-05T05:00:00.000Z')
    // A New York series, daily at 08:00 (13:00 UTC). From Tokyo the person made
    // Jan 7 all-day and fixed: 15:00 UTC on the 6th to 14:59 UTC on the 7th. Its
    // start falls on New York's Jan 6, the day before the one it is seen on.
    const series = makeSeriesRow({
      freq: 'daily',
      weekdays: null,
      startMinutes: 8 * 60,
      timeZone: 'America/New_York',
    })
    mockSelectWhere.mockResolvedValueOnce([
      {
        startAt: new Date('2026-01-06T15:00:00.000Z'),
        endAt: new Date('2026-01-07T14:59:00.000Z'),
        allDay: true,
        fixed: true,
      },
    ])

    const plan = await planSeriesGeneration(series, now, undefined, { skipFixedDays: true })

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    // 22:00 on Tokyo's Jan 6: the day before the kept one keeps its occurrence.
    expect(starts).toContain('2026-01-06T13:00:00.000Z')
    // 22:00 on Tokyo's Jan 7: inside the kept all-day occurrence, so no second one.
    expect(starts).not.toContain('2026-01-07T13:00:00.000Z')
  })

  it('with skipFixedDays, an all-day fixed occurrence with no end holds its local day', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z')
    const series = makeSeriesRow({ freq: 'daily', weekdays: null })
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-06T00:00:00.000Z'), endAt: null, allDay: true, fixed: true },
    ])

    const plan = await planSeriesGeneration(series, now, undefined, { skipFixedDays: true })

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    expect(starts).toContain('2026-01-05T10:00:00.000Z')
    expect(starts).not.toContain('2026-01-06T10:00:00.000Z')
  })

  // #291 case 3b. The rule edit's DELETE and the read above both look past
  // `now`, so an occurrence that started earlier today is neither removed nor
  // seen, and the new rule's slot later today would land beside it.
  it('with skipStartedDay, a day whose occurrence already started gets no second one (#291)', async () => {
    const now = new Date('2026-01-05T09:30:00.000Z')
    // The rule moved from 09:00 to 18:00 at 09:30; today's 09:00 has started.
    const series = makeSeriesRow({
      freq: 'daily',
      weekdays: null,
      startMinutes: 18 * 60,
      generatedThrough: now,
    })
    mockSelectWhere
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ startAt: new Date('2026-01-05T09:00:00.000Z') }, { startAt: null }])

    const plan = await planSeriesGeneration(series, now, undefined, {
      skipFixedDays: true,
      skipStartedDay: true,
    })

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    expect(starts).not.toContain('2026-01-05T18:00:00.000Z')
    expect(starts[0]).toBe('2026-01-06T18:00:00.000Z')
    // The read: this user's occurrences of this series, of any status, that
    // started before the window opens, on the window's first local day or, all
    // day, with a span still running when it opens (#301).
    expect(mockSelectWhere).toHaveBeenNthCalledWith(
      2,
      and(
        eq(events.userId, 'user-123'),
        inArray(events.seriesId, seriesFamilyOf(['series-1'], 'user-123')),
        lt(events.startAt, now),
        or(
          gte(events.startAt, new Date('2026-01-05T00:00:00.000Z')),
          and(eq(events.allDay, true), gte(events.endAt, now)),
        ),
      ),
    )
  })

  // #301. An all-day occurrence saved in another zone starts before the
  // series' local midnight, so "started today" alone never sees it while it runs.
  it('with skipStartedDay, an all-day occurrence under way from before the day holds its span', async () => {
    // 07:00 on New York's Jan 7, inside all of Tokyo's Jan 7 (15:00Z Jan 6 to 14:59Z Jan 7).
    const now = new Date('2026-01-07T12:00:00.000Z')
    const series = makeSeriesRow({
      freq: 'daily',
      weekdays: null,
      startMinutes: 8 * 60,
      timeZone: 'America/New_York',
      generatedThrough: now,
    })
    mockSelectWhere.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        startAt: new Date('2026-01-06T15:00:00.000Z'),
        endAt: new Date('2026-01-07T14:59:00.000Z'),
        allDay: true,
      },
    ])

    const plan = await planSeriesGeneration(series, now, undefined, {
      skipFixedDays: true,
      skipStartedDay: true,
    })

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    expect(starts).not.toContain('2026-01-07T13:00:00.000Z')
    expect(starts[0]).toBe('2026-01-08T13:00:00.000Z')
  })

  it('with skipStartedDay, that span holds only itself: a later slot the same day is kept', async () => {
    const now = new Date('2026-01-07T12:00:00.000Z')
    // 10:00 in New York is 15:00Z, after the Tokyo span ends at 14:59Z.
    const series = makeSeriesRow({
      freq: 'daily',
      weekdays: null,
      startMinutes: 10 * 60,
      timeZone: 'America/New_York',
      generatedThrough: now,
    })
    mockSelectWhere.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        startAt: new Date('2026-01-06T15:00:00.000Z'),
        endAt: new Date('2026-01-07T14:59:00.000Z'),
        allDay: true,
      },
      // No end: the local-day rule, and its day (New York's Jan 6) is behind the window.
      { startAt: new Date('2026-01-06T15:00:00.000Z'), endAt: null, allDay: true },
    ])

    const plan = await planSeriesGeneration(series, now, undefined, { skipStartedDay: true })

    const plannedRows = plan.rows
    expect((plannedRows[0]!.startAt as Date).toISOString()).toBe('2026-01-07T15:00:00.000Z')
  })

  it('with skipStartedDay, the day is read in the series’ own zone (#291)', async () => {
    // 03:30 UTC on Jan 6 is 22:30 on Jan 5 in New York, whose day began at 05:00 UTC.
    const now = new Date('2026-01-06T03:30:00.000Z')
    const series = makeSeriesRow({
      freq: 'daily',
      weekdays: null,
      startMinutes: 23 * 60,
      timeZone: 'America/New_York',
      generatedThrough: now,
    })
    mockSelectWhere
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ startAt: new Date('2026-01-05T14:00:00.000Z') }])

    const plan = await planSeriesGeneration(series, now, undefined, { skipStartedDay: true })

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    // 23:00 on New York's Jan 5 is skipped; Jan 6 is the first new one.
    expect(starts[0]).toBe('2026-01-07T04:00:00.000Z')
    expect(gte).toHaveBeenCalledWith(events.startAt, new Date('2026-01-05T05:00:00.000Z'))
  })

  it('without skipStartedDay, the started day is not read: the sweep', async () => {
    const now = new Date('2026-01-05T09:30:00.000Z')
    const series = makeSeriesRow({ freq: 'daily', weekdays: null, startMinutes: 18 * 60 })

    const plan = await planSeriesGeneration(series, now)

    expect(mockSelect).toHaveBeenCalledTimes(1)
    const plannedRows = plan.rows
    expect((plannedRows[0]!.startAt as Date).toISOString()).toBe('2026-01-05T18:00:00.000Z')
  })

  it('without skipFixedDays, a fixed occurrence holds only its own instant: the sweep', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z')
    const series = makeSeriesRow({ id: 'series-1' })
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-12T09:00:00.000Z'), fixed: true },
    ])

    const plan = await planSeriesGeneration(series, now)

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    expect(starts).toContain('2026-01-12T10:00:00.000Z')
  })

  it('with skipLocalDays, leaves a skipped local day empty at any time (#518)', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z')
    const series = makeSeriesRow({ id: 'series-1' })
    // Google skipped Monday the 12th at 09:00; the rule now stands at 10:00.
    const skipLocalDays = localDayKeys(null, [Date.parse('2026-01-12T09:00:00.000Z')])

    const plan = await planSeriesGeneration(series, now, undefined, { skipLocalDays })

    const plannedRows = plan.rows
    const starts = plannedRows.map((r) => (r.startAt as Date).toISOString())
    expect(starts).toContain('2026-01-05T10:00:00.000Z')
    expect(starts).not.toContain('2026-01-12T10:00:00.000Z')
    expect(starts).toContain('2026-01-19T10:00:00.000Z')
  })

  it('generates into a caller-supplied window, past days included (#26 day series)', async () => {
    // Thursday: the Mon–Wed days a drag covered are already behind now.
    const now = new Date('2026-01-08T12:00:00.000Z')
    const until = new Date('2026-01-07T23:59:59.999Z')
    const series = makeSeriesRow({
      weekdays: [1, 2, 3],
      startMinutes: 540,
      until,
      generatedThrough: new Date('2026-01-05T08:59:00.000Z'),
    })
    const window = {
      from: new Date('2026-01-05T09:00:00.000Z'),
      to: new Date('2026-01-08T00:00:00.000Z'),
    }

    const plan = await planSeriesGeneration(series, now, window)

    expect(plan.rows.length).toBe(3)
    const plannedRows = plan.rows
    expect(plannedRows.map((r) => (r.startAt as Date).toISOString())).toEqual([
      '2026-01-05T09:00:00.000Z',
      '2026-01-06T09:00:00.000Z',
      '2026-01-07T09:00:00.000Z',
    ])
    // The dedupe read covers the same window.
    expect(gte).toHaveBeenCalledWith(events.startAt, window.from)
    expect(lt).toHaveBeenCalledWith(events.startAt, window.to)
    expect(plan.generatedThrough).toEqual(until)
  })

  it('keeps a mark already past the sliding window end', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z')
    const ahead = new Date('2026-05-01T00:00:00.000Z')

    const plan = await planSeriesGeneration(makeSeriesRow({ generatedThrough: ahead }), now)

    expect(plan.rows).toHaveLength(0)
    expect(plan.generatedThrough).toEqual(ahead)
  })
})

// A rule edit works out its rows before its one write (#295): the plan reads,
// never writes, and with `replacing` reads the rows as the edit's DELETE will
// leave them.
describe('planSeriesGeneration', () => {
  beforeEach(() => vi.clearAllMocks())

  const now = new Date('2026-01-05T00:00:00.000Z') // Monday

  function startsOf(rows: readonly { readonly startAt?: Date | null }[]): string[] {
    return rows.map((row) => row.startAt!.toISOString())
  }

  it('answers the rows and the mark generation would write, and writes nothing', async () => {
    const plan = await planSeriesGeneration(makeSeriesRow({ visibility: 'public' }), now)

    expect(startsOf(plan.rows)).toContain('2026-01-05T10:00:00.000Z')
    expect(plan.rows[0]).toMatchObject({
      userId: 'user-123',
      seriesId: 'series-1',
      status: 'pending',
      visibility: 'public',
    })
    expect(plan.generatedThrough).toEqual(new Date('2026-03-02T00:00:00.000Z'))
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('with replacing, a row the DELETE removes counts as gone and a kept fixed one holds its day', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      // Removed by the edit: its slot is generated again.
      { startAt: new Date('2026-01-12T10:00:00.000Z'), fixed: false },
      // Kept (fixed on its own): its day gets no new occurrence.
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: true },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: true },
    })

    const starts = startsOf(plan.rows)
    expect(starts).toContain('2026-01-12T10:00:00.000Z')
    expect(starts).not.toContain('2026-01-19T10:00:00.000Z')
  })

  it('with replacing and keepFixed false, a fixed row is removed too: its day is rebuilt', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: true },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: false },
    })

    expect(startsOf(plan.rows)).toContain('2026-01-19T10:00:00.000Z')
  })

  it('with replacing, a row starting at or before `after` stays and still dedupes its slot', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-12T10:00:00.000Z'), fixed: false },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      replacing: { after: new Date('2026-01-12T10:00:00.000Z'), keepFixed: true },
    })

    expect(startsOf(plan.rows)).not.toContain('2026-01-12T10:00:00.000Z')
  })

  // #416: a rule edit's DELETE also keeps every event a Google link points at,
  // which the read here cannot tell from a row it removes.
  it('with replacing, a kept linked row’s instant is taken though its row reads as removed', async () => {
    const kept = new Date('2026-01-12T10:00:00.000Z')
    mockSelectWhere.mockResolvedValueOnce([
      // The linked row itself: pending, after `after`, not fixed.
      { startAt: kept, fixed: false },
      // Removed by the edit: its slot is generated again.
      { startAt: new Date('2026-01-19T10:00:00.000Z'), fixed: false },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: true, keptStartAtMs: new Set([kept.getTime()]) },
    })

    const starts = startsOf(plan.rows)
    expect(starts).not.toContain('2026-01-12T10:00:00.000Z')
    expect(starts).toContain('2026-01-19T10:00:00.000Z')
  })

  it('a kept linked row holds its instant only, never its day, fixed or not', async () => {
    // A fixed series un-fixed by the edit (keepFixed false): the linked row is
    // still stored fixed, and the same batch frees it.
    const kept = new Date('2026-01-12T12:00:00.000Z')
    mockSelectWhere.mockResolvedValueOnce([{ startAt: kept, fixed: true }])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: false, keptStartAtMs: new Set([kept.getTime()]) },
    })

    // The rule's own slot that day (10:00) is another instant, so it is generated.
    expect(startsOf(plan.rows)).toContain('2026-01-12T10:00:00.000Z')
  })

  // #771: the rebuild's DELETE keeps every row a check-in names, so the read
  // here sees which ones and reads them as staying.
  it('reads whether each row carries a check-in', async () => {
    await planSeriesGeneration(makeSeriesRow(), now)

    expect(mockSelect).toHaveBeenCalledWith(expect.objectContaining({ checkedIn: 'hasCheckIn' }))
  })

  it('with replacing, a checked-in row stays and takes its instant, but holds no day', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      // Checked in early: the DELETE keeps it, so its slot gets no second row.
      { startAt: new Date('2026-01-12T10:00:00.000Z'), fixed: false, checkedIn: true },
      // Checked in, at another time of day: the rule's own slot that day is still generated.
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: false, checkedIn: true },
      // Removed by the edit: its slot is generated again.
      { startAt: new Date('2026-01-26T10:00:00.000Z'), fixed: false, checkedIn: false },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: true },
    })

    const starts = startsOf(plan.rows)
    expect(starts).not.toContain('2026-01-12T10:00:00.000Z')
    expect(starts).toContain('2026-01-19T10:00:00.000Z')
    expect(starts).toContain('2026-01-26T10:00:00.000Z')
  })

  it('a checked-in row the edit frees holds its instant only, as a kept linked row does', async () => {
    // A fixed series un-fixed by the edit (keepFixed false): the row is still
    // stored fixed, and the same batch frees it.
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-12T10:00:00.000Z'), fixed: true, checkedIn: true },
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: true, checkedIn: true },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: false },
    })

    const starts = startsOf(plan.rows)
    expect(starts).not.toContain('2026-01-12T10:00:00.000Z')
    expect(starts).toContain('2026-01-19T10:00:00.000Z')
  })

  // #797: a completed occurrence is never removed by a rebuild (both DELETEs
  // take pending rows alone), so the read takes rows of every status and a
  // completed one holds its slot as a checked-in one does.
  it('reads the series’ rows of every status, not only pending ones', async () => {
    await planSeriesGeneration(makeSeriesRow(), now)

    const read = vi.mocked(and).mock.calls[0]!
    expect(read).toContainEqual(SERIES_1_FAMILY)
    expect(read).not.toContainEqual(expect.objectContaining({ col: 'events.status' }))
  })

  it('with replacing, a completed row stays and takes its instant, but holds no day', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      // Completed early: the DELETE keeps it, so its slot gets no second row.
      { startAt: new Date('2026-01-12T10:00:00.000Z'), fixed: false, status: 'completed' },
      // Completed, at another time of day: the rule's own slot that day is still generated.
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: false, status: 'completed' },
      // Pending: removed by the edit, so its slot is generated again.
      { startAt: new Date('2026-01-26T10:00:00.000Z'), fixed: false, status: 'pending' },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: true },
    })

    const starts = startsOf(plan.rows)
    expect(starts).not.toContain('2026-01-12T10:00:00.000Z')
    expect(starts).toContain('2026-01-19T10:00:00.000Z')
    expect(starts).toContain('2026-01-26T10:00:00.000Z')
  })

  it('a completed row the edit frees holds its instant only, as a checked-in one does', async () => {
    // A fixed series un-fixed by the edit (keepFixed false): its completed rows are stored fixed.
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-12T10:00:00.000Z'), fixed: true, status: 'completed' },
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: true, status: 'completed' },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: false },
    })

    const starts = startsOf(plan.rows)
    expect(starts).not.toContain('2026-01-12T10:00:00.000Z')
    expect(starts).toContain('2026-01-19T10:00:00.000Z')
  })

  it('a completed row fixed on its own is kept as fixed: it holds its day', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: true, status: 'completed' },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipFixedDays: true,
      replacing: { after: now, keepFixed: true },
    })

    expect(startsOf(plan.rows)).not.toContain('2026-01-19T10:00:00.000Z')
  })

  it('in the sweep, a completed row dedupes its own instant and holds no day', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { startAt: new Date('2026-01-12T10:00:00.000Z'), fixed: false, status: 'completed' },
      { startAt: new Date('2026-01-19T09:00:00.000Z'), fixed: true, status: 'completed' },
    ])

    const plan = await planSeriesGeneration(makeSeriesRow(), now)

    const starts = startsOf(plan.rows)
    expect(starts).not.toContain('2026-01-12T10:00:00.000Z')
    expect(starts).toContain('2026-01-19T10:00:00.000Z')
  })

  it('takes a kept instant alongside the skipped slots, each from its own set', async () => {
    const skipped = new Date('2026-01-12T10:00:00.000Z')
    const kept = new Date('2026-01-19T10:00:00.000Z')

    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      replacing: { after: now, keepFixed: true, keptStartAtMs: new Set([kept.getTime()]) },
      skipStartAtMs: new Set([skipped.getTime()]),
    })

    const starts = startsOf(plan.rows)
    expect(starts).not.toContain(skipped.toISOString())
    expect(starts).not.toContain(kept.toISOString())
    expect(starts).toContain('2026-01-26T10:00:00.000Z')
  })
})

interface GuardedPlan {
  readonly rows: ReadonlyArray<{ startAt: Date; seriesId: string }>
  readonly generatedThrough: Date
}

interface GuardedWrite {
  readonly series: SeriesRow
  readonly plan: GuardedPlan
}

/** What the sweep handed its one guarded write, in the order the series were read. */
function guardedWrites(sweep = 0): readonly GuardedWrite[] {
  return mockWriteGuarded.mock.calls[sweep]![0] as GuardedWrite[]
}

/** The plan the sweep handed the guarded write for its `index`-th written series. */
function guardedPlan(index: number): GuardedPlan {
  return guardedWrites()[index]!.plan
}

/** The guarded write taking every series row: every planned row is inserted. */
function claimEverySeries(): void {
  mockWriteGuarded.mockImplementation(async (writes: readonly GuardedWrite[]) =>
    writes.map(({ plan }) => ({ claimed: true, inserted: plan.rows.length, failed: false })),
  )
}

describe('generateEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    claimEverySeries()
  })

  it('sweeps all of a user series rows and sums seed counts', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      makeSeriesRow({ id: 's1' }),
      makeSeriesRow({ id: 's2' }),
    ])

    const total = await generateEvents('user-123')

    expect(total).toBeGreaterThan(0)
    expect(total).toBe(guardedPlan(0).rows.length + guardedPlan(1).rows.length)
    expect(mockSelectFrom).toHaveBeenNthCalledWith(1, eventSeries)
    expect(mockSelect).toHaveBeenCalled()
  })

  // #386: a rule edit can land between the sweep's read of a series and its
  // write. The sweep's only write is the one conditional on the row it read.
  it('writes each series only through the guarded write, with the row as it was read', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
    const series = makeSeriesRow({
      id: 's1',
      updatedAt: new Date('2026-01-02T03:04:05.678Z'),
      generatedThrough: new Date('2026-01-04T00:00:00.000Z'),
    })
    mockSelectWhere.mockResolvedValueOnce([series])

    await generateEvents('user-123')

    expect(mockWriteGuarded).toHaveBeenCalledTimes(1)
    expect(guardedWrites()).toHaveLength(1)
    expect(guardedWrites()[0]!.series).toBe(series)
    const plan = guardedPlan(0)
    expect(plan.rows.length).toBeGreaterThan(0)
    expect(plan.rows.every((row) => row.seriesId === 's1')).toBe(true)
    expect(plan.generatedThrough).toEqual(
      resolveGenerationWindow(new Date('2026-01-05T00:00:00.000Z')).to,
    )
    // No unguarded INSERT and no id-only mark UPDATE.
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('counts nothing for a series that changed since it was read, and still sweeps the rest', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      makeSeriesRow({ id: 'edited' }),
      makeSeriesRow({ id: 'steady' }),
    ])
    mockWriteGuarded.mockImplementationOnce(async (writes: readonly GuardedWrite[]) =>
      writes.map(({ series, plan }) =>
        series.id === 'edited'
          ? { claimed: false, inserted: 0, failed: false }
          : { claimed: true, inserted: plan.rows.length, failed: false },
      ),
    )

    const total = await generateEvents('user-123')

    expect(mockWriteGuarded).toHaveBeenCalledTimes(1)
    expect(guardedWrites().map((write) => write.series.id)).toEqual(['edited', 'steady'])
    expect(total).toBe(guardedPlan(1).rows.length)
    expect(total).toBeGreaterThan(0)
    expect(logger.info).toHaveBeenCalledWith(
      { userId: 'user-123', seriesId: 'edited' },
      'Series generation skipped: the series changed since the sweep read it',
    )
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('does not log a series whose write failed as changed: the writer reported it', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      makeSeriesRow({ id: 'broken' }),
      makeSeriesRow({ id: 'steady' }),
    ])
    mockWriteGuarded.mockImplementationOnce(async (writes: readonly GuardedWrite[]) =>
      writes.map(({ series, plan }) =>
        series.id === 'broken'
          ? { claimed: false, inserted: 0, failed: true }
          : { claimed: true, inserted: plan.rows.length, failed: false },
      ),
    )

    const total = await generateEvents('user-123')

    expect(total).toBe(guardedPlan(1).rows.length)
    expect(vi.mocked(logger.info).mock.calls.map(([, message]) => message)).not.toContain(
      'Series generation skipped: the series changed since the sweep read it',
    )
  })

  it('second sweep at the same instant inserts zero (idempotent)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))

    const series = makeSeriesRow()
    mockSelectWhere.mockResolvedValueOnce([series])

    const first = await generateEvents('user-123')
    expect(first).toBeGreaterThan(0)

    const advancedThrough = guardedPlan(0).generatedThrough
    mockSelectWhere.mockResolvedValueOnce([{ ...series, generatedThrough: advancedThrough }])

    const second = await generateEvents('user-123')

    expect(second).toBe(0)
    // Same instant, same mark, no row: the second sweep has nothing to write (#442).
    expect(guardedWrites(1)).toEqual([])

    vi.useRealTimers()
  })

  // #442: a sweep that changes nothing writes nothing, so the series row keeps
  // its `updated_at`. Only a sweep with rows to insert or a mark to move claims it.
  it('writes nothing for a series with no row due and a mark that stays put', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
    const until = new Date('2025-12-01T00:00:00.000Z')
    const elapsed = makeSeriesRow({ id: 'elapsed', until, generatedThrough: until })
    const ahead = makeSeriesRow({
      id: 'ahead',
      generatedThrough: new Date('2026-06-01T00:00:00.000Z'),
    })
    mockSelectWhere.mockResolvedValueOnce([elapsed, ahead, makeSeriesRow({ id: 'due' })])

    const total = await generateEvents('user-123')

    // The sweep's only write to a series is this seam: neither unchanged one reaches it.
    const written = guardedWrites().map((write) => write.series.id)
    expect(written).toEqual(['due'])
    expect(total).toBe(guardedPlan(0).rows.length)
    expect(logger.info).not.toHaveBeenCalledWith(
      expect.anything(),
      'Series generation skipped: the series changed since the sweep read it',
    )
    vi.useRealTimers()
  })

  // cybond-specs#53: one read of every series' rows in the window, not one per
  // series, each series planned against its own rows alone.
  it('reads every series’ window rows once and dedupes each series against its own', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
    const slot = new Date('2026-01-12T10:00:00.000Z')
    const nextSlot = new Date('2026-02-02T10:00:00.000Z')
    const window = resolveGenerationWindow(new Date('2026-01-05T00:00:00.000Z'))
    mockSelectWhere
      .mockResolvedValueOnce([
        makeSeriesRow({ id: 's1' }),
        makeSeriesRow({ id: 's2' }),
        makeSeriesRow({ id: 's3' }),
      ])
      .mockResolvedValueOnce([
        { seriesId: 's1', startAt: slot, endAt: null, allDay: false, fixed: false },
        { seriesId: 's1', startAt: nextSlot, endAt: null, allDay: false, fixed: false },
        { seriesId: null, startAt: new Date('2026-01-19T10:00:00.000Z') },
        { seriesId: 'gone', startAt: new Date('2026-01-26T10:00:00.000Z') },
      ])

    await generateEvents('user-123')

    // The series, then their rows: two reads, whatever the series count.
    expect(mockSelectWhere).toHaveBeenCalledTimes(2)
    expect(mockSelectFrom).toHaveBeenNthCalledWith(2, events)
    expect(mockSelectWhere).toHaveBeenNthCalledWith(
      2,
      and(
        eq(events.userId, 'user-123'),
        gte(events.startAt, window.from),
        lt(events.startAt, window.to),
        isNotNull(events.seriesId),
      ),
    )
    expect(mockSelect.mock.calls[1]![0]).toEqual({
      seriesId: events.seriesId,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      status: events.status,
      checkedIn: 'hasCheckIn',
    })
    const starts = guardedWrites().map((write) => write.plan.rows.map((row) => row.startAt))
    expect(starts[0]).not.toContainEqual(slot)
    expect(starts[0]).not.toContainEqual(nextSlot)
    expect(starts[1]).toContainEqual(slot)
    expect(starts[1]).toContainEqual(nextSlot)
    expect(starts[2]).toContainEqual(new Date('2026-01-19T10:00:00.000Z'))
    expect(starts[2]).toContainEqual(new Date('2026-01-26T10:00:00.000Z'))
    expect(starts[0]).toHaveLength(starts[1]!.length - 2)
    vi.useRealTimers()
  })

  // cybond-specs#57: a source keeps an upcoming event done or checked in when
  // it is merged; the merged series plans against it, so that day gets no twin.
  it('plans a merged series against the rows of every series merged into it, at any depth', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
    const doneSlot = new Date('2026-01-12T10:00:00.000Z')
    const checkedSlot = new Date('2026-01-19T10:00:00.000Z')
    const ended = new Date('2026-01-04T00:00:00.000Z')
    mockSelectWhere
      .mockResolvedValueOnce([
        makeSeriesRow({ id: 'merged' }),
        makeSeriesRow({ id: 'source', mergedIntoId: 'middle', until: ended }),
        makeSeriesRow({ id: 'middle', mergedIntoId: 'merged', until: ended }),
        makeSeriesRow({ id: 'apart' }),
      ])
      .mockResolvedValueOnce([
        { seriesId: 'middle', startAt: doneSlot, status: 'completed', checkedIn: false },
        { seriesId: 'source', startAt: checkedSlot, status: 'pending', checkedIn: true },
      ])

    await generateEvents('user-123')

    const plans = new Map(
      guardedWrites().map((write) => [
        write.series.id,
        write.plan.rows.map((row) => (row.startAt as Date).getTime()),
      ]),
    )
    expect(plans.get('merged')).not.toContain(doneSlot.getTime())
    expect(plans.get('merged')).not.toContain(checkedSlot.getTime())
    expect(plans.get('merged')!.length).toBeGreaterThan(0)
    // A series apart from the family still plans both days.
    expect(plans.get('apart')).toContain(doneSlot.getTime())
    expect(plans.get('apart')).toContain(checkedSlot.getTime())
    vi.useRealTimers()
  })

  it('still claims a series whose mark moves though no row is due', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
    // Mondays 10:00: the window ends Monday 2026-03-02 at 00:00, so none is due past this mark.
    const swept = makeSeriesRow({ generatedThrough: new Date('2026-02-24T00:00:00.000Z') })
    mockSelectWhere.mockResolvedValueOnce([swept])

    await generateEvents('user-123')

    expect(guardedWrites()).toHaveLength(1)
    expect(guardedPlan(0).rows).toEqual([])
    expect(guardedPlan(0).generatedThrough.getTime()).toBeGreaterThan(
      swept.generatedThrough!.getTime(),
    )
    vi.useRealTimers()
  })
})

// cybond-specs#44: an imported series skips the slots Google cancelled, moved
// (an override's original slot) or EXDATEd. The sync and the sweep pass them in.
describe('planSeriesGeneration skip slots', () => {
  beforeEach(() => vi.clearAllMocks())

  it('skips the given slot instants, writing nothing', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z') // Monday
    const firstSlot = new Date('2026-01-05T10:00:00.000Z')
    const window = resolveGenerationWindow(now)
    const all = await planSeriesGeneration(makeSeriesRow(), now, window)
    const skipped = await planSeriesGeneration(makeSeriesRow(), now, window, {
      skipStartAtMs: new Set([firstSlot.getTime()]),
    })
    expect(all.rows.map((r) => r.startAt)).toContainEqual(firstSlot)
    expect(skipped.rows).toHaveLength(all.rows.length - 1)
    expect(skipped.rows.map((r) => r.startAt)).not.toContainEqual(firstSlot)
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('imported series skip slots', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    claimEverySeries()
  })

  it('planSeriesGeneration leaves out a skipped slot', async () => {
    const now = new Date('2026-01-05T00:00:00.000Z')
    const slot = new Date('2026-01-05T10:00:00.000Z')
    const plan = await planSeriesGeneration(makeSeriesRow(), now, undefined, {
      skipStartAtMs: new Set([slot.getTime()]),
    })
    const rows = plan.rows
    expect(rows.map((r) => r.startAt)).not.toContainEqual(slot)
  })

  it("the sweep reads the user's imported skip slots once and hands each series its own", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
    const slot = new Date('2026-01-05T10:00:00.000Z')
    mockImportedSkipSlots.mockResolvedValueOnce(new Map([['s1', new Set([slot.getTime()])]]))
    mockSelectWhere.mockResolvedValueOnce([
      makeSeriesRow({ id: 's1' }),
      makeSeriesRow({ id: 's2' }),
    ])
    await generateEvents('user-123')
    expect(mockImportedSkipSlots).toHaveBeenCalledTimes(1)
    expect(mockImportedSkipSlots).toHaveBeenCalledWith('user-123', expect.any(Promise))
    const first = guardedPlan(0).rows
    const second = guardedPlan(1).rows
    expect(first.map((r) => r.startAt)).not.toContainEqual(slot)
    expect(second.map((r) => r.startAt)).toContainEqual(slot)
    vi.useRealTimers()
  })

  // #569: a rule edit moved the series' time, so Google's slot still stands at
  // the old one; the sweep skips its day, as the edit did (`skippedDays`).
  it('the sweep skips the day of a slot at another time, in the series’ zone', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
    // Monday 22:00 in New York, already Tuesday in UTC; the rule is Mondays at 10:00.
    const oldSlot = new Date('2026-01-13T03:00:00.000Z')
    const newSlot = new Date('2026-01-12T15:00:00.000Z')
    mockImportedSkipSlots.mockResolvedValueOnce(new Map([['s1', new Set([oldSlot.getTime()])]]))
    mockSelectWhere.mockResolvedValueOnce([
      makeSeriesRow({ id: 's1', timeZone: 'America/New_York' }),
      makeSeriesRow({ id: 's2', timeZone: 'America/New_York' }),
    ])
    await generateEvents('user-123')
    expect(guardedPlan(0).rows.map((r) => r.startAt)).not.toContainEqual(newSlot)
    expect(guardedPlan(1).rows.map((r) => r.startAt)).toContainEqual(newSlot)
    vi.useRealTimers()
  })

  // #904: an off-rule row an adoption kept stands outside the series; the
  // sweep puts no occurrence on its instant, yet skips no day for it.
  it('the sweep skips a kept off-rule row by instant, never by day', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
    const onRule = new Date('2026-01-12T10:00:00.000Z')
    const otherTime = new Date('2026-01-19T15:00:00.000Z')
    const sameDay = new Date('2026-01-19T10:00:00.000Z')
    mockKeptInstanceStarts.mockResolvedValueOnce(
      new Map([['s1', new Set([onRule.getTime(), otherTime.getTime()])]]),
    )
    mockSelectWhere.mockResolvedValueOnce([
      makeSeriesRow({ id: 's1' }),
      makeSeriesRow({ id: 's2' }),
    ])
    await generateEvents('user-123')
    expect(mockKeptInstanceStarts).toHaveBeenCalledTimes(1)
    expect(mockKeptInstanceStarts).toHaveBeenCalledWith('user-123')
    const first = guardedPlan(0).rows.map((r) => r.startAt)
    expect(first).not.toContainEqual(onRule)
    expect(first).toContainEqual(sameDay)
    expect(guardedPlan(1).rows.map((r) => r.startAt)).toContainEqual(onRule)
    vi.useRealTimers()
  })
})

// cybond-specs#46: per-weekday variants, and a plan scoped to one weekday.
describe('planSeriesGeneration — day variants', () => {
  beforeEach(() => vi.clearAllMocks())

  const now = new Date('2026-01-05T00:00:00.000Z') // Monday
  const week = { from: now, to: new Date('2026-01-12T00:00:00.000Z') }
  const note: DetailBlock[] = [{ id: 'n1', kind: 'note', text: 'Warm up', shared: false }]

  function byStart(rows: readonly { readonly startAt?: Date | null }[]): Map<string, unknown> {
    return new Map(rows.map((row) => [row.startAt!.toISOString(), row]))
  }

  it('stamps each weekday its variant’s parsed details and title, the series’ elsewhere', async () => {
    const series = makeSeriesRow({
      weekdays: [1, 2, 3],
      details: note,
      dayVariants: [
        { weekday: 1, title: 'Morning A', details: [] },
        // Its own invalid list: parseStoredDetails reports a stored value once
        // per process (#116), and an earlier case here reported `id: 'x'`.
        { weekday: 2, details: [{ id: 'v2', kind: 'mystery' }] as unknown as DetailBlock[] },
      ],
    })

    const plan = await planSeriesGeneration(series, now, week)

    const rows = byStart(plan.rows)
    expect(rows.get('2026-01-05T10:00:00.000Z')).toMatchObject({ title: 'Morning A', details: [] })
    // An invalid stored list stamps [] for its day and is reported once.
    expect(rows.get('2026-01-06T10:00:00.000Z')).toMatchObject({ title: 'Gym', details: [] })
    expect(rows.get('2026-01-07T10:00:00.000Z')).toMatchObject({ title: 'Gym', details: note })
    expect(reportMessage).toHaveBeenCalledTimes(1)
  })

  it('onlyWeekday plans that weekday’s rows alone', async () => {
    const series = makeSeriesRow({ weekdays: [1, 2] })

    const plan = await planSeriesGeneration(series, now, week, { onlyWeekday: 2 })

    expect(plan.rows.map((row) => row.startAt!.toISOString())).toEqual(['2026-01-06T10:00:00.000Z'])
  })
})

// Against Postgres: tests/integration/held-day-refill.pg.test.ts.
describe('refillHeldDays (#1119)', () => {
  const MARK = new Date('2026-03-02T00:00:00.000Z')
  const MONDAY = new Date('2026-01-12T10:00:00.000Z')
  const timed = {
    seriesId: 'ended-1',
    startAt: new Date('2026-01-12T18:00:00.000Z'),
    endAt: null,
    allDay: false,
    held: ['series-1'],
  }
  /** The refill's series read answers `series`, each with those in `merged` merged into it. */
  const withFamily = (series: readonly SeriesRow[], merged: readonly string[] = []) =>
    series.map((row) => ({ series: row, family: [row.id, ...merged] }))
  const seriesRead = (series: readonly SeriesRow[], merged?: readonly string[]): void => {
    mockSelectWhere.mockResolvedValueOnce(withFamily(series, merged))
  }
  /** The guarded write finding the series changed, `times` times over. */
  const loseTheClaim = (times: number): void => {
    for (let i = 0; i < times; i += 1) {
      mockWriteGuarded.mockImplementationOnce(async (writes: readonly GuardedWrite[]) =>
        writes.map(() => ({ claimed: false, inserted: 0, failed: false })),
      )
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    claimEverySeries()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:00:00.000Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    mockSelectWhere.mockReset().mockResolvedValue([])
  })

  it('writes the one slot of a timed row’s day, and keeps the series’ mark', async () => {
    const series = makeSeriesRow({ generatedThrough: MARK })
    seriesRead([series])

    expect(await refillHeldDays('user-123', [timed])).toBe(1)

    expect(mockSelectWhere.mock.calls[0]![0]).toEqual({
      op: 'and',
      conds: [
        { op: 'eq', col: 'eventSeries.userId', val: 'user-123' },
        { op: 'inArray', col: 'eventSeries.id', val: ['series-1'] },
      ],
    })
    expect(mockSelect.mock.calls[0]).toEqual([
      {
        series: eventSeries,
        family: {
          op: 'sql',
          text: 'array(?)',
          params: [{ op: 'outerFamily', userId: 'user-123' }],
        },
      },
    ])
    expect(mockWriteGuarded).toHaveBeenCalledTimes(1)
    expect(guardedPlan(0).rows.map((row) => row.startAt)).toEqual([MONDAY])
    expect(guardedPlan(0).generatedThrough).toEqual(MARK)
  })

  it('writes the slots inside an all-day row’s span', async () => {
    seriesRead([makeSeriesRow({ generatedThrough: MARK, freq: 'daily', weekdays: null })])
    const startAt = new Date('2026-01-12T00:00:00.000Z')
    const endAt = new Date('2026-01-13T23:59:59.999Z')

    await refillHeldDays('user-123', [{ ...timed, startAt, endAt, allDay: true }])

    expect(guardedPlan(0).rows.map((row) => row.startAt)).toEqual([
      MONDAY,
      new Date('2026-01-13T10:00:00.000Z'),
    ])
  })

  it('writes nothing for a series never generated, nor for a day its rule leaves out', async () => {
    seriesRead([makeSeriesRow(), makeSeriesRow({ generatedThrough: MARK, weekdays: [2] })])

    expect(await refillHeldDays('user-123', [timed])).toBe(0)

    expect(mockWriteGuarded).toHaveBeenCalledWith([])
  })

  it('writes the days of several rows once each, all of a series’ in its one write', async () => {
    seriesRead([
      makeSeriesRow({ generatedThrough: MARK }),
      makeSeriesRow({ id: 'series-2', generatedThrough: MARK }),
    ])
    const later = new Date('2026-01-12T20:00:00.000Z')
    const nextWeek = new Date('2026-01-19T18:00:00.000Z')

    const refilled = await refillHeldDays('user-123', [
      timed,
      { ...timed, startAt: later },
      { ...timed, startAt: nextWeek, held: ['series-1', 'series-2'] },
      { ...timed, startAt: null },
      { ...timed, held: null },
    ])

    expect(refilled).toBe(3)
    expect(mockSelectWhere.mock.calls[0]![0]).toMatchObject({
      conds: [{}, { op: 'inArray', val: ['series-1', 'series-2'] }],
    })
    expect(mockWriteGuarded).toHaveBeenCalledTimes(1)
    const monday = new Date('2026-01-19T10:00:00.000Z')
    expect(guardedPlan(0).rows.map((row) => row.startAt)).toEqual([MONDAY, monday])
    expect(guardedPlan(1).rows.map((row) => row.startAt)).toEqual([monday])
  })

  it('leaves out where a row of the call stood: the holder’s own instant, or the series’ own', async () => {
    const series = makeSeriesRow({ generatedThrough: MARK })
    for (const seriesId of ['series-1', 'other']) {
      seriesRead([series])
      const own = { ...timed, seriesId, startAt: MONDAY, held: null }
      expect(await refillHeldDays('user-123', [timed, own])).toBe(seriesId === 'other' ? 1 : 0)
    }
    seriesRead([series])
    expect(await refillHeldDays('user-123', [timed, { ...timed, startAt: MONDAY }])).toBe(0)
  })

  it('leaves out where a row of a series merged into it stood', async () => {
    seriesRead([makeSeriesRow({ generatedThrough: MARK })], ['merged-1'])
    const own = { ...timed, seriesId: 'merged-1', startAt: MONDAY, held: null }

    expect(await refillHeldDays('user-123', [timed, own])).toBe(0)
  })

  it('reads the series’ rows once for all its days, and holds each day by its own', async () => {
    seriesRead([makeSeriesRow({ generatedThrough: MARK, freq: 'daily', weekdays: null })])
    const day = (n: number, hour: number) => new Date(Date.UTC(2026, 0, n, hour))
    mockSelectWhere.mockResolvedValueOnce([
      // All-day, under way as the 12th opens and over before the 14th.
      { startAt: day(11, 0), endAt: new Date(+day(13, 0) - 1), allDay: true },
      { startAt: day(16, 20), endAt: null, allDay: false },
      // Timed, past the next day's slot; and an all-day one with no end stored.
      { startAt: day(17, 20), endAt: day(18, 14), allDay: false },
      { startAt: day(17, 0), endAt: null, allDay: true },
      { startAt: null, endAt: null, allDay: false },
    ])

    const deleted = [12, 14, 16, 18].map((n) => ({ ...timed, startAt: day(n, 18) }))
    expect(await refillHeldDays('user-123', deleted)).toBe(2)

    expect(guardedPlan(0).rows.map((row) => row.startAt)).toEqual([day(14, 10), day(18, 10)])
    // The series, then its rows from the first day's opening to the last one's end.
    expect(mockSelectWhere).toHaveBeenCalledTimes(2)
    expect(mockSelectWhere.mock.calls[1]![0]).toMatchObject({
      conds: [
        {},
        {},
        { op: 'lt', col: 'events.startAt', val: day(19, 0) },
        {
          conds: [
            { op: 'gte', col: 'events.startAt', val: day(12, 0) },
            { conds: [{}, { op: 'gte', col: 'events.endAt', val: day(12, 0) }] },
          ],
        },
      ],
    })
  })

  it('reads no rows when every day the deleted ones held is past the series’ mark', async () => {
    seriesRead([makeSeriesRow({ generatedThrough: new Date('2026-01-10T00:00:00.000Z') })])

    expect(await refillHeldDays('user-123', [timed])).toBe(0)

    expect(mockSelectWhere).toHaveBeenCalledTimes(1)
  })

  it('reads and plans again only the series that changed since its read', async () => {
    const one = makeSeriesRow({ generatedThrough: MARK })
    const two = makeSeriesRow({ id: 'series-2', generatedThrough: MARK })
    const moved = { ...two, startMinutes: 660, updatedAt: new Date('2026-01-05T00:00:01.000Z') }
    seriesRead([one, two])
    mockWriteGuarded.mockImplementationOnce(async () => {
      seriesRead([moved])
      return [
        { claimed: true, inserted: 1, failed: false },
        { claimed: false, inserted: 0, failed: false },
      ]
    })

    const held = ['series-1', 'series-2']
    expect(await refillHeldDays('user-123', [{ ...timed, held }])).toBe(2)

    expect(mockWriteGuarded).toHaveBeenCalledTimes(2)
    const [again] = mockWriteGuarded.mock.calls[1]![0] as readonly GuardedWrite[]
    expect(again).toMatchObject({ series: moved })
    expect(again!.plan.rows.map((row) => row.startAt)).toEqual([
      new Date('2026-01-12T11:00:00.000Z'),
    ])
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('leaves the day to a row the other write added', async () => {
    const series = makeSeriesRow({ generatedThrough: MARK })
    seriesRead([series])
    mockWriteGuarded.mockImplementationOnce(async () => {
      seriesRead([series])
      mockSelectWhere.mockResolvedValueOnce([{ startAt: MONDAY, endAt: null, allDay: false }])
      return [{ claimed: false, inserted: 0, failed: false }]
    })

    expect(await refillHeldDays('user-123', [timed])).toBe(0)

    expect(mockWriteGuarded).toHaveBeenLastCalledWith([])
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it.each([
    [2, 1],
    [3, 0],
  ])('after %i lost claims has written %i, and says so once it gives up', async (lost, written) => {
    const series = makeSeriesRow({ generatedThrough: MARK })
    loseTheClaim(lost)
    mockSelectWhere.mockImplementation(async (condition: { conds: { col?: string }[] }) =>
      condition.conds[0]!.col === 'eventSeries.userId' ? withFamily([series]) : [],
    )

    expect(await refillHeldDays('user-123', [timed])).toBe(written)

    expect(mockWriteGuarded).toHaveBeenCalledTimes(3)
    expect(vi.mocked(logger.warn).mock.calls).toEqual(
      written === 1 ? [] : [[{ userId: 'user-123', seriesIds: ['series-1'] }, expect.any(String)]],
    )
  })
})
