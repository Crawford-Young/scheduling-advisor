import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'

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
    movedFromAt: 'events.movedFromAt',
    visibility: 'events.visibility',
    locationVisible: 'events.locationVisible',
    descriptionVisible: 'events.descriptionVisible',
    details: 'events.details',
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
  sql: vi.fn(() => ({ mapWith: () => ({ op: 'sql' }) })),
}))
// A series' family (cybond-specs#57): its SQL is pinned in its own test.
vi.mock('@/server/queries/series-family', () => ({
  seriesFamilyOf: (ids: readonly string[], userId: string) => ({ op: 'family', ids, userId }),
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: { op: 'seriesStamp' } }))

// The sweep's one conditional write for all its series (#386, cybond-specs#53);
// its SQL is pinned in src/server/guarded-generation.sql.test.ts. Here it claims
// every series unless a test says the series changed since the sweep read it.
const mockWriteGuarded = vi.hoisted(() => vi.fn())
const mockWriteRestored = vi.hoisted(() => vi.fn())
vi.mock('@/server/guarded-generation', () => ({
  writeGuardedGenerations: mockWriteGuarded,
  writeRestored: mockWriteRestored,
}))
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

// The sharing choices of single sessions (cybond-specs#64): their queries are
// pinned in src/server/sharing-choice-rows.test.ts.
const choiceRows = vi.hoisted(() => ({
  sharingChoicesOf: vi.fn(),
  storedSessionsOf: vi.fn(),
  countedSessions: vi.fn((_series: unknown, _choices: unknown, rows: unknown) => rows),
}))
vi.mock('@/server/sharing-choice-rows', () => choiceRows)

import {
  generateEvents,
  planSeriesGeneration as planGeneration,
  restoreDeletedDays,
  type GenerationOptions,
  type GenerationPlan,
} from '@/server/generation'
import { localDayKeys, resolveGenerationWindow } from '@/lib/series-generation'
import { reportMessage } from '@/lib/report-error'
import { logger } from '@/lib/logger'
import { events, eventSeries } from '@/db/schema'
import { and, eq, gte, inArray, isNotNull, lt, or } from 'drizzle-orm'
import { seriesFamilyOf } from '@/server/queries/series-family'
import type { SessionSharingChoice } from '@/lib/session-sharing'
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
  wasImported: boolean
  importFrom: { key: string }[] | null
  importSkips: string[] | null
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
    wasImported: false,
    importFrom: null,
    importSkips: null,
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

/** A plan of a series with no sharing choice, unless `options` has some. */
function planSeriesGeneration(
  series: Parameters<typeof planGeneration>[0],
  now: Date,
  window?: Parameters<typeof planGeneration>[2],
  options: Partial<GenerationOptions> = {},
): Promise<GenerationPlan> {
  return planGeneration(series, now, window, { sharingChoices: [], ...options })
}

beforeEach(() => {
  choiceRows.sharingChoicesOf.mockReset().mockResolvedValue(new Map())
  choiceRows.storedSessionsOf.mockReset().mockResolvedValue(new Map())
})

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

    const dedupe = vi.mocked(and).mock.calls.find(([owner]) => isOwner(owner))!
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
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: { op: 'sql' },
      startAt: events.startAt,
      movedFromAt: events.movedFromAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      status: events.status,
      checkedIn: 'hasCheckIn',
      seriesId: events.seriesId,
      seriesSlot: events.seriesSlot,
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
          and(
            gte(events.movedFromAt, new Date('2026-01-05T00:00:00.000Z')),
            lt(events.movedFromAt, now),
          ),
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

  it('counts no row it is told to leave out: its day still gets its own', async () => {
    const onMonday = { startAt: new Date('2026-01-12T10:00:00.000Z'), fixed: true }
    const starts = async (leftOut?: ReadonlySet<string>): Promise<string[]> => {
      mockSelectWhere.mockResolvedValueOnce([{ ...onMonday, id: 'from-tuesday' }])
      const options = { skipFixedDays: true, leftOut }
      return startsOf((await planSeriesGeneration(makeSeriesRow(), now, undefined, options)).rows)
    }

    expect(await starts()).not.toContain('2026-01-12T10:00:00.000Z')
    expect(await starts(new Set(['another']))).not.toContain('2026-01-12T10:00:00.000Z')
    expect(await starts(new Set(['from-tuesday']))).toContain('2026-01-12T10:00:00.000Z')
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

  // Two sessions of one time on one day: one was moved there by hand.
  it.each([
    ['the moved one read first', ['moved', 'standing', 'beside']],
    ['the moved one read last', ['beside', 'standing', 'moved']],
  ])('gives the time to the session standing where the series makes it, %s', async (_, order) => {
    const session = (id: string, start: string) => ({
      id,
      seriesId: 'series-1',
      seriesSlot: 0,
      startAt: new Date(start),
      endAt: new Date(new Date(start).getTime() + 30 * 60_000),
      allDay: false,
      fixed: false,
    })
    const rows: Record<string, ReturnType<typeof session>> = {
      moved: session('moved', '2026-01-12T11:00:00.000Z'),
      beside: session('beside', '2026-01-12T11:00:00.000Z'),
      standing: session('standing', '2026-01-12T10:00:00.000Z'),
    }
    mockSelectWhere.mockResolvedValueOnce(order.map((id) => rows[id]))
    const stored = makeSeriesRow()

    const plan = await planSeriesGeneration({ ...stored, startMinutes: 12 * 60 }, now, undefined, {
      replacing: { after: now, keepFixed: true, stored },
    })

    // No session is at the new time.
    const at = new Date('2026-01-12T12:00:00.000Z').getTime()
    expect(plan.pairing!.byStart.get(at)?.id).toBe('standing')
    expect(plan.pairing!.unpaired.map(({ id }) => id)).toEqual(['beside', 'moved'])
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

    const read = vi.mocked(and).mock.calls.find(([owner]) => isOwner(owner))!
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

/** The condition that keeps a read to the signed-in person's rows. */
function isOwner(cond: unknown): boolean {
  return (cond as { readonly col?: unknown } | undefined)?.col === 'events.userId'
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
        or(
          and(gte(events.startAt, window.from), lt(events.startAt, window.to)),
          and(gte(events.movedFromAt, window.from), lt(events.movedFromAt, window.to)),
        ),
        isNotNull(events.seriesId),
      ),
    )
    expect(mockSelect.mock.calls[1]![0]).toEqual({
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: { op: 'sql' },
      seriesId: events.seriesId,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      status: events.status,
      checkedIn: 'hasCheckIn',
      seriesSlot: events.seriesSlot,
      movedFromAt: events.movedFromAt,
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

// cybond-specs#90: the marks of an imported session, and the days of an imported
// series the person deleted. Both on a real Postgres:
// tests/integration/import-origin*.pg.test.ts.
describe('the days of an imported series', () => {
  const NOW = new Date('2026-01-05T00:00:00.000Z') // Monday
  const KEY = 'google-series'
  const FIRST = new Date('2026-01-05T10:00:00.000Z')
  const SECOND = new Date('2026-01-12T10:00:00.000Z')
  const imported = (overrides: Partial<SeriesRow> = {}): SeriesRow =>
    makeSeriesRow({ importFrom: [{ key: KEY }], ...overrides })
  const starts = (rows: GenerationPlan['rows']) => rows.map(({ startAt }) => startAt)
  const stored = (overrides: object) => ({
    id: 'row-1',
    seriesId: 'series-1',
    seriesSlot: 0,
    startAt: SECOND,
    endAt: new Date('2026-01-12T11:00:00.000Z'),
    allDay: false,
    status: 'pending',
    fixed: false,
    checkedIn: false,
    importDay: null,
    ...overrides,
  })

  beforeEach(() => vi.clearAllMocks())

  it('marks each session with the event and day it is made for, and one of the person’s own with neither', async () => {
    const { rows } = await planSeriesGeneration(imported(), NOW)
    expect(rows[0]).toMatchObject({ importKeys: [KEY], importDay: '2026-01-05' })
    expect(rows[1]).toMatchObject({ importKeys: [KEY], importDay: '2026-01-12' })

    const own = await planSeriesGeneration(makeSeriesRow(), NOW)
    expect(own.rows[0]).toMatchObject({ importKeys: null, importDay: null })
  })

  it('leaves out a day the person deleted, and no other', async () => {
    const all = await planSeriesGeneration(imported(), NOW)
    const { rows } = await planSeriesGeneration(
      imported({ importSkips: [`2026-01-12 ${KEY}`] }),
      NOW,
    )
    expect(starts(rows)).not.toContainEqual(SECOND)
    expect(rows).toHaveLength(all.rows.length - 1)
  })

  it.each([
    ['at its time', {}],
    ['moved, made for that day', { startAt: FIRST, endAt: FIRST, importDay: '2026-01-12' }],
  ])('a listed day a session still stands for %s is planned as any other', async (_how, row) => {
    const plan = async (importSkips: string[] | null) => {
      mockSelectWhere.mockResolvedValueOnce([stored(row)])
      return starts((await planSeriesGeneration(imported({ importSkips }), NOW)).rows)
    }
    expect(await plan([`2026-01-12 ${KEY}`])).toEqual(await plan(null))
  })

  describe('brought back by Restore', () => {
    const MARK = new Date('2026-02-01T00:00:00.000Z')
    const deleted = (overrides: Partial<SeriesRow> = {}): SeriesRow =>
      imported({ importSkips: [`2026-01-12 ${KEY}`], generatedThrough: MARK, ...overrides })
    const ids = (...all: string[]): ReadonlySet<string> => new Set(all)
    const written = () =>
      mockWriteRestored.mock.calls.map(
        ([write]) => write as { series: SeriesRow; plan: GenerationPlan },
      )

    beforeEach(() => mockWriteRestored.mockReset().mockResolvedValue(true))

    it('makes only the sessions of the listed days, and keeps the mark', async () => {
      const series = deleted()
      mockSelectWhere.mockResolvedValueOnce([series])

      await restoreDeletedDays('user-123', ids('series-1'), ids('series-1'), NOW)

      expect(written()).toHaveLength(1)
      expect(written()[0]!.series).toBe(series)
      expect(starts(written()[0]!.plan.rows)).toEqual([SECOND])
      expect(written()[0]!.plan.generatedThrough).toBe(MARK)
    })

    it('makes none for a series that no longer stands, and empties its list', async () => {
      mockSelectWhere.mockResolvedValueOnce([deleted()])
      await restoreDeletedDays('user-123', ids('series-1'), ids(), NOW)
      expect(written().map(({ plan }) => plan.rows)).toEqual([[]])
    })

    it('leaves alone a series not asked for, and one with no list', async () => {
      mockSelectWhere.mockResolvedValueOnce([
        deleted({ id: 'other' }),
        imported({ id: 'series-1' }),
      ])
      await restoreDeletedDays('user-123', ids('series-1'), ids('series-1'), NOW)
      expect(mockWriteRestored).not.toHaveBeenCalled()
    })

    it('plans again only the series that changed in between', async () => {
      const rows = [deleted(), deleted({ id: 'series-2' })]
      mockSelectWhere.mockImplementation(async (cond: { readonly col?: unknown }) =>
        cond.col === 'eventSeries.userId' ? rows : [],
      )
      mockWriteRestored.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      const both = ids('series-1', 'series-2')

      await restoreDeletedDays('user-123', both, both, NOW)

      expect(written().map(({ series }) => series.id)).toEqual(['series-1', 'series-2', 'series-2'])
      mockSelectWhere.mockReset().mockResolvedValue([])
    })

    it('gives up on one that keeps changing, so its list stays', async () => {
      mockSelectWhere.mockImplementation(async (cond: { readonly col?: unknown }) =>
        cond.col === 'eventSeries.userId' ? [deleted()] : [],
      )
      mockWriteRestored.mockResolvedValue(false)

      await expect(
        restoreDeletedDays('user-123', ids('series-1'), ids('series-1'), NOW),
      ).rejects.toThrow('kept changing')
      expect(mockWriteRestored).toHaveBeenCalledTimes(3)
      mockSelectWhere.mockReset().mockResolvedValue([])
    })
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

// cybond-specs#58: several times a day. A kept occurrence holds its own slot of
// its day, so the day's other times are still made.
describe('planSeriesGeneration: several times a day', () => {
  beforeEach(() => vi.clearAllMocks())

  const monday = new Date('2026-01-05T00:00:00.000Z')
  const day = { from: monday, to: new Date('2026-01-06T00:00:00.000Z') }
  const slots: SeriesSlot[] = [{ slot: 1, startMinutes: 1080, durationMin: 30 }]
  const series = makeSeriesRow({ slots })
  const REBUILD = { skipFixedDays: true, skipStartedDay: true }
  const planned = (rows: readonly { startAt?: Date | null; seriesSlot?: number }[]): unknown[] =>
    rows.map((row) => [row.startAt!.toISOString().slice(11, 16), row.seriesSlot])

  function keptRow(overrides: object = {}): object {
    return {
      seriesId: 'series-1',
      seriesSlot: 0,
      startAt: new Date('2026-01-05T14:00:00.000Z'),
      endAt: new Date('2026-01-05T15:00:00.000Z'),
      allDay: false,
      fixed: true,
      status: 'pending',
      ...overrides,
    }
  }

  it('stamps each row with the slot it is for', async () => {
    const plan = await planSeriesGeneration(series, monday, day)
    expect(planned(plan.rows)).toEqual([
      ['10:00', 0],
      ['18:00', 1],
    ])
  })

  it.each([
    [0, [['18:00', 1]]],
    [1, [['10:00', 0]]],
  ])('keeps the other time of a day whose slot %i holds a fixed one', async (seriesSlot, rows) => {
    mockSelectWhere.mockResolvedValueOnce([keptRow({ seriesSlot })]).mockResolvedValueOnce([])
    const plan = await planSeriesGeneration(series, monday, day, REBUILD)
    expect(planned(plan.rows)).toEqual(rows)
  })

  it('reads a fixed one of a merged series as the nearest time, never by its own number', async () => {
    const startAt = new Date('2026-01-05T17:00:00.000Z')
    mockSelectWhere
      .mockResolvedValueOnce([keptRow({ seriesId: 'merged-away', seriesSlot: 0, startAt })])
      .mockResolvedValueOnce([])
    const plan = await planSeriesGeneration(series, monday, day, REBUILD)
    expect(planned(plan.rows)).toEqual([['10:00', 0]])
  })

  it('makes a later time today when only an earlier one has started', async () => {
    const now = new Date('2026-01-05T09:30:00.000Z')
    const moved = makeSeriesRow({ startMinutes: 600, slots })
    mockSelectWhere
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([keptRow({ startAt: new Date('2026-01-05T09:00:00.000Z') })])
    const plan = await planSeriesGeneration(moved, now, { from: now, to: day.to }, REBUILD)
    expect(planned(plan.rows)).toEqual([['18:00', 1]])
  })

  it('makes nothing on a day whose started occurrence is all day', async () => {
    const now = new Date('2026-01-05T09:30:00.000Z')
    mockSelectWhere
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([keptRow({ allDay: true, startAt: monday })])
    const plan = await planSeriesGeneration(series, now, { from: now, to: day.to }, REBUILD)
    expect(plan.rows).toEqual([])
  })

  it('onlySlots plans those times alone', async () => {
    const plan = await planSeriesGeneration(series, monday, day, { onlySlots: [1] })
    expect(planned(plan.rows)).toEqual([['18:00', 1]])
  })
})

// Which stored session has which time is `pairSessions` (src/lib/series-match.ts);
// here, what the plan of a rebuild does with the answer (cybond-specs#58).
describe('planSeriesGeneration: the sessions a rebuild keeps', () => {
  beforeEach(() => vi.clearAllMocks())

  const monday = new Date('2026-01-05T00:00:00.000Z')
  const day = { from: monday, to: new Date('2026-01-06T00:00:00.000Z') }
  const series = makeSeriesRow({ slots: [{ slot: 1, startMinutes: 1080, durationMin: 30 }] })
  const rebuild = {
    skipFixedDays: true,
    skipStartedDay: true,
    replacing: { after: monday, keepFixed: true },
  }
  const at = (time: string): Date => new Date(`2026-01-05T${time}:00.000Z`)
  const planned = (rows: readonly { startAt?: Date | null; seriesSlot?: number }[]): unknown[] =>
    rows.map((row) => [row.startAt!.toISOString().slice(11, 16), row.seriesSlot])

  function session(id: string, time: string, overrides: object = {}): object {
    return {
      id,
      seriesId: 'series-1',
      seriesSlot: 0,
      startAt: at(time),
      endAt: null,
      allDay: false,
      fixed: false,
      status: 'pending',
      checkedIn: false,
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: true,
      details: null,
      ...overrides,
    }
  }

  function stored(rows: readonly object[], started: readonly object[] = []): void {
    mockSelectWhere.mockResolvedValueOnce([...rows]).mockResolvedValueOnce([...started])
  }

  it('renumbers a kept session that stands where another time now runs', async () => {
    stored([session('kept', '18:00', { status: 'completed' })])
    const plan = await planSeriesGeneration(series, monday, day, rebuild)
    expect(planned(plan.rows)).toEqual([['10:00', 0]])
    expect(plan.renumbered).toEqual([{ id: 'kept', slot: 1 }])
  })

  it('does not renumber a kept session of a merged series', async () => {
    stored([
      session('merged', '18:00', { seriesId: 'merged-away', status: 'completed' }),
      session('own', '10:00', { fixed: true }),
    ])
    const plan = await planSeriesGeneration(series, monday, day, rebuild)
    expect(planned(plan.rows)).toEqual([])
    expect(plan.renumbered).toEqual([])
  })

  it('pairs a session already begun with the time of its number, begun too', async () => {
    const now = at('10:30')
    stored([], [session('begun', '10:00')])
    const plan = await planSeriesGeneration(series, now, { from: now, to: day.to }, rebuild)
    expect(planned(plan.rows)).toEqual([['18:00', 1]])
    expect(plan.pairing!.byStart.get(at('10:00').getTime())?.id).toBe('begun')
  })

  it('holds the instant of a completed all-day session, and none of one it removes', async () => {
    stored([
      session('done', '10:00', { allDay: true, status: 'completed' }),
      session('gone', '18:00', { allDay: true }),
    ])
    const plan = await planSeriesGeneration(series, monday, day, rebuild)
    expect(planned(plan.rows)).toEqual([['18:00', 1]])
  })

  describe('with a session a person moved', () => {
    const elsewhere = new Date('2026-01-07T12:00:00.000Z')
    const done = { status: 'completed', movedFromAt: at('10:00') }

    it('leaves the day a done one came from without a second one', async () => {
      stored([session('moved', '10:00', { ...done, startAt: elsewhere })])
      const plan = await planSeriesGeneration(series, monday, day, rebuild)
      expect(planned(plan.rows)).toEqual([['18:00', 1]])
    })

    it('fills the day of one the rebuild removes', async () => {
      stored([session('moved', '10:00', { movedFromAt: at('10:00'), startAt: elsewhere })])
      const plan = await planSeriesGeneration(series, monday, day, rebuild)
      expect(planned(plan.rows)).toEqual([
        ['10:00', 0],
        ['18:00', 1],
      ])
    })

    it.each([
      ['on the day itself', at('00:00')],
      ['on a later day', new Date('2026-01-07T00:00:00.000Z')],
    ])('leaves the day of a done one made all-day %s without a second', async (_name, startAt) => {
      stored([session('moved', '00:00', { ...done, allDay: true, startAt })])
      const plan = await planSeriesGeneration(series, monday, day, rebuild)
      expect(planned(plan.rows)).toEqual([['18:00', 1]])
    })

    it.each([
      ['no second session for a done Fixed one', 'completed', [['18:00', 1]]],
      [
        'its session again for a Fixed one still to come',
        'pending',
        [
          ['10:00', 0],
          ['18:00', 1],
        ],
      ],
    ])('gives the day %s', async (_name, status, rows) => {
      const moved = { status, fixed: true, movedFromAt: at('10:00'), startAt: elsewhere }
      stored([session('moved', '10:00', moved)])
      const plan = await planSeriesGeneration(series, monday, day, {
        ...rebuild,
        replacing: { ...rebuild.replacing, keepFixed: true },
      })
      expect(planned(plan.rows)).toEqual(rows)
    })

    it('fills the day of a Fixed one still to come that was made all-day', async () => {
      const allDay = { fixed: true, allDay: true, movedFromAt: at('10:00') }
      stored([session('moved', '00:00', { ...allDay, startAt: new Date('2026-01-07T00:00:00Z') })])
      const plan = await planSeriesGeneration(series, monday, day, {
        ...rebuild,
        replacing: { ...rebuild.replacing, keepFixed: true },
      })
      expect(planned(plan.rows)).toEqual([
        ['10:00', 0],
        ['18:00', 1],
      ])
    })

    it('takes no other start: the day it was done on keeps its own session', async () => {
      const nextMonday = new Date('2026-01-12T10:00:00.000Z')
      stored([session('moved', '10:00', { ...done, startAt: at('18:00') })])
      const plan = await planSeriesGeneration(series, monday, day, rebuild)
      expect(planned(plan.rows)).toEqual([['18:00', 1]])
      stored([session('moved', '10:00', { ...done, movedFromAt: nextMonday })])
      const other = await planSeriesGeneration(series, monday, day, rebuild)
      expect(planned(other.rows)).toEqual([
        ['10:00', 0],
        ['18:00', 1],
      ])
    })

    it('holds no day the rule no longer plans', async () => {
      const tuesday = new Date('2026-01-06T10:00:00.000Z')
      stored([session('there', '12:00', { ...done, movedFromAt: tuesday, startAt: elsewhere })])
      const plan = await planSeriesGeneration(series, monday, day, rebuild)
      expect(planned(plan.rows)).toEqual([
        ['10:00', 0],
        ['18:00', 1],
      ])
    })

    it.each([
      ['the time it was planned at', 'series-1', 0],
      ['the nearest time, for a session of a merged series', 'merged-away', 1],
    ])('keeps the day free of %s when nothing is replaced', async (_name, seriesId, seriesSlot) => {
      mockSelectWhere.mockResolvedValueOnce([
        session('moved', '10:00', { ...done, seriesId, seriesSlot, startAt: elsewhere }),
      ])
      const plan = await planSeriesGeneration(series, monday, day, {})
      expect(planned(plan.rows)).toEqual([['18:00', 1]])
    })

    it('keeps the earlier part of today for one moved off it to a past day', async () => {
      const now = at('10:30')
      const lastWeek = new Date('2026-01-02T12:00:00.000Z')
      const later = makeSeriesRow({ startMinutes: 1080 })
      // Moved from 10:00 today, before the rule moved to 18:00.
      stored([], [session('moved', '10:00', { ...done, startAt: lastWeek })])
      const plan = await planSeriesGeneration(later, now, { from: now, to: day.to }, rebuild)
      expect(planned(plan.rows)).toEqual([])
    })

    const weekLater = new Date('2026-01-12T10:00:00Z')

    describe('standing at a time the rule plans, on a day it did not come from', () => {
      const tuesday = new Date('2026-01-06T10:00:00.000Z')
      const both = [
        ['10:00', 0],
        ['18:00', 1],
      ]
      const origins = [
        ['a day the rule plans', weekLater],
        ['a day it no longer plans', tuesday],
      ] as const
      const kinds = [
        ['a pending one', {}],
        ['a completed one', { status: 'completed' }],
        ['a checked-in one', { checkedIn: true }],
        ['a Fixed one', { fixed: true, status: 'completed' }],
        ['an all-day one', { allDay: true, status: 'completed' }],
        [
          'a Fixed all-day one',
          { allDay: true, fixed: true, status: 'completed', endAt: at('23:00') },
        ],
      ] as const
      const cases = kinds.flatMap(([kind, overrides]) =>
        origins.map(([from, movedFromAt]) => [kind, from, { ...overrides, movedFromAt }] as const),
      )

      it.each(cases)('leaves that day its own for %s from %s, when filled', async (_k, _f, row) => {
        mockSelectWhere.mockResolvedValueOnce([session('moved', '10:00', row)])
        const plan = await planSeriesGeneration(series, monday, day, {})
        expect(planned(plan.rows)).toEqual(both)
      })

      it.each(cases)(
        'leaves that day its own for %s from %s, when rebuilt',
        async (_k, _f, row) => {
          stored([session('moved', '10:00', row)])
          const plan = await planSeriesGeneration(series, monday, day, rebuild)
          expect(planned(plan.rows)).toEqual(both)
        },
      )

      it.each(cases)('leaves today its own for %s from %s, once begun', async (_k, _f, row) => {
        const now = at('10:30')
        const later = makeSeriesRow({ startMinutes: 1080 })
        stored([], [session('moved', '10:00', row)])
        const plan = await planSeriesGeneration(later, now, { from: now, to: day.to }, rebuild)
        expect(planned(plan.rows)).toEqual([['18:00', 0]])
      })

      it('holds the part of today already begun for an all-day one that came from it', async () => {
        const now = at('10:30')
        const later = makeSeriesRow({ startMinutes: 1080 })
        const friday = new Date('2026-01-02T00:00:00.000Z')
        const row = { allDay: true, startAt: friday, endAt: at('23:00'), movedFromAt: at('10:00') }
        stored([], [session('moved', '00:00', row)])
        const plan = await planSeriesGeneration(later, now, { from: now, to: day.to }, rebuild)
        expect(planned(plan.rows)).toEqual([])
      })
    })

    describe('beside a new session at its very start', () => {
      const from = new Date('2026-01-12T10:00:00.000Z')
      const shares = (rows: readonly object[]): unknown[] =>
        (rows as Record<string, unknown>[]).map((row) => [
          row.visibility,
          row.locationVisible,
          row.descriptionVisible,
        ])
      const open = {
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: true,
      } as const
      const shared = makeSeriesRow({ ...open, slots: series.slots })
      const closed = { visibility: 'private', locationVisible: false, descriptionVisible: false }
      const others = ['public', true, true]

      it.each([
        ['still to come', {}],
        ['done', { status: 'completed' }],
        ['checked in', { checkedIn: true }],
      ])('gives the new one no more than it shares: %s', async (_name, state) => {
        const row = { movedFromAt: from, ...closed, ...state }
        mockSelectWhere.mockResolvedValueOnce([session('moved', '10:00', row)])
        const plan = await planSeriesGeneration(shared, monday, day, {})
        expect(planned(plan.rows)).toEqual([
          ['10:00', 0],
          ['18:00', 1],
        ])
        expect(shares(plan.rows)).toEqual([['private', false, false], others])
      })

      it('leaves out the edited one, which stands at another start once saved', async () => {
        const row = { movedFromAt: from, ...closed, status: 'completed' }
        mockSelectWhere.mockResolvedValueOnce([session('moved', '10:00', row)])
        const plan = await planSeriesGeneration(shared, monday, day, {
          replacing: { after: monday, keepFixed: true, movedId: 'moved' },
        })
        expect(planned(plan.rows)).toEqual([
          ['10:00', 0],
          ['18:00', 1],
        ])
        expect(shares(plan.rows)).toEqual([others, others])
      })

      it('takes the strictest of two there, part by part', async () => {
        const row = { movedFromAt: from, ...open }
        mockSelectWhere.mockResolvedValueOnce([
          session('one', '10:00', { ...row, visibility: 'friends' }),
          session('two', '10:00', { ...row, locationVisible: false }),
        ])
        const plan = await planSeriesGeneration(shared, monday, day, {})
        expect(shares(plan.rows)).toEqual([['friends', false, true], others])
      })

      it('never gives it more than the series does', async () => {
        const row = { movedFromAt: from, ...open }
        mockSelectWhere.mockResolvedValueOnce([session('moved', '10:00', row)])
        const plan = await planSeriesGeneration(
          makeSeriesRow({ ...closed, visibility: 'private' }),
          monday,
          day,
          {},
        )
        expect(shares(plan.rows)).toEqual([['private', false, false]])
      })

      it.each([
        ['one a rebuild removes', {}, others],
        ['one a rebuild keeps', { status: 'completed' }, ['private', false, false]],
      ])('counts in a rebuild: %s', async (_name, state, level) => {
        stored([session('moved', '10:00', { movedFromAt: from, ...closed, ...state })])
        const plan = await planSeriesGeneration(shared, monday, day, rebuild)
        expect(shares(plan.rows)).toEqual([level, others])
      })
    })

    it('holds the instant of a Fixed one still to come when nothing is replaced', async () => {
      const from = new Date('2026-01-12T10:00:00.000Z')
      mockSelectWhere.mockResolvedValueOnce([
        session('moved', '10:00', { fixed: true, movedFromAt: from }),
      ])
      const plan = await planSeriesGeneration(series, monday, day, {})
      expect(planned(plan.rows)).toEqual([['18:00', 1]])
    })

    it('takes one moved off a later start today from the window alone', async () => {
      const now = at('10:30')
      const earlier = session('moved', '10:00', {
        ...done,
        movedFromAt: at('18:00'),
        seriesSlot: 1,
      })
      stored([earlier], [earlier])
      const plan = await planSeriesGeneration(series, now, { from: now, to: day.to }, rebuild)
      expect(planned(plan.rows)).toEqual([])
    })

    it('passes over one that began on an earlier day and holds none of today', async () => {
      const now = at('09:00')
      const friday = new Date('2026-01-02T12:00:00.000Z')
      const tuesday = new Date('2026-01-06T10:00:00.000Z')
      stored([], [session('moved', '10:00', { ...done, movedFromAt: tuesday, startAt: friday })])
      const plan = await planSeriesGeneration(series, now, { from: now, to: day.to }, rebuild)
      expect(planned(plan.rows)).toEqual([
        ['10:00', 0],
        ['18:00', 1],
      ])
    })
  })

  describe('with a session that stays from a removed start, and another to be removed', () => {
    const other = session('other', '12:00', { seriesSlot: 2 })
    const evening = session('evening', '18:00', { seriesSlot: 1 })

    it('names a Fixed one still to come as in the way', async () => {
      stored([session('stays', '09:00', { fixed: true }), other, evening])
      const plan = await planSeriesGeneration(series, monday, day, rebuild)
      expect(plan.pairing!.blocking?.id).toBe('stays')
    })

    it.each([
      ['completed', { status: 'completed' }, rebuild],
      ['checked-in', { checkedIn: true }, rebuild],
      [
        'checked-in, once the series is no longer Fixed',
        { checkedIn: true },
        { ...rebuild, replacing: { after: monday, keepFixed: false } },
      ],
    ])('makes the new time where the Fixed one is %s', async (_label, stays, options) => {
      stored([session('stays', '09:00', { fixed: true, ...stays }), other, evening])
      const plan = await planSeriesGeneration(series, monday, day, options)
      expect(plan.pairing!.blocking).toBeUndefined()
      expect(planned(plan.rows)).toContainEqual(['10:00', 0])
    })

    it('makes the new time where the Fixed one has begun', async () => {
      const now = at('09:30')
      stored([other, evening], [session('stays', '09:00', { fixed: true })])
      const plan = await planSeriesGeneration(
        series,
        now,
        { from: now, to: day.to },
        {
          ...rebuild,
          replacing: { after: now, keepFixed: true },
        },
      )
      expect(plan.pairing!.blocking).toBeUndefined()
      expect(planned(plan.rows)).toContainEqual(['10:00', 0])
    })
  })

  it('leaves the session the edit moves out of the pairing', async () => {
    stored([session('moved', '10:00')])
    const plan = await planSeriesGeneration(series, monday, day, {
      ...rebuild,
      replacing: { ...rebuild.replacing, movedId: 'moved' },
    })
    expect(plan.pairing).toMatchObject({ unpaired: [] })
    expect(plan.pairing!.byStart.size).toBe(0)
    expect(planned(plan.rows)).toEqual([
      ['10:00', 0],
      ['18:00', 1],
    ])
  })

  it('makes no second row where a completed session the edit moves stands', async () => {
    stored([session('moved', '10:00', { status: 'completed' })])
    const plan = await planSeriesGeneration(series, monday, day, {
      ...rebuild,
      replacing: { ...rebuild.replacing, movedId: 'moved' },
    })
    expect(planned(plan.rows)).toEqual([['18:00', 1]])
  })

  describe('of one time alone (onlySlots)', () => {
    const base = { ...rebuild, onlySlots: [0] }

    it('leaves the sessions of the other times out', async () => {
      stored([session('morning', '10:00'), session('evening', '18:00', { seriesSlot: 1 })])
      const plan = await planSeriesGeneration(series, monday, day, base)
      expect(planned(plan.rows)).toEqual([['10:00', 0]])
      expect(plan.pairing).toMatchObject({ unpaired: [], blocking: undefined })
    })

    it('gives the time a kept session of another, and makes that one’s own again', async () => {
      stored([session('kept', '10:00', { seriesSlot: 1, fixed: true })])
      const plan = await planSeriesGeneration(series, monday, day, base)
      expect(planned(plan.rows)).toEqual([['18:00', 1]])
      expect(plan.renumbered).toEqual([{ id: 'kept', slot: 0 }])
    })

    it('makes none of the other time where it has a session that day still', async () => {
      stored([
        session('kept', '10:00', { seriesSlot: 1, fixed: true }),
        session('evening', '18:00', { seriesSlot: 1 }),
      ])
      const plan = await planSeriesGeneration(series, monday, day, base)
      expect(planned(plan.rows)).toEqual([])
    })

    it('makes none of the other time where a session that stays stands', async () => {
      stored([
        session('kept', '10:00', { seriesSlot: 1, fixed: true }),
        session('there', '18:00', { fixed: true }),
      ])
      const plan = await planSeriesGeneration(series, monday, day, base)
      expect(planned(plan.rows)).toEqual([])
    })

    it('makes no row at a start where the other time has a session that stays beside its own', async () => {
      stored([
        session('kept', '10:00', { seriesSlot: 1, fixed: true }),
        session('morning', '10:00'),
      ])
      const plan = await planSeriesGeneration(series, monday, day, base)
      expect(planned(plan.rows)).toEqual([])
    })
  })
})

describe('the sharing chosen for single sessions (cybond-specs#64)', () => {
  const NOW = new Date('2026-01-05T00:00:00.000Z')
  const TUESDAY = '2026-01-13T09:00:00.000Z'
  const RULE = {
    freq: 'weekly' as const,
    weekdays: [2],
    startMinutes: 540,
    timeZone: 'UTC',
    visibility: 'public' as const,
    locationVisible: true,
    descriptionVisible: true,
  }
  const OPEN = {
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    sharedBlockIds: [],
  }
  const choice = (over: Partial<SessionSharingChoice> = {}): SessionSharingChoice => ({
    id: 'choice-1',
    originalStartAt: new Date(TUESDAY),
    timeZone: 'UTC',
    seriesSlot: 0,
    onRule: true,
    visibility: 'private',
    locationHidden: false,
    descriptionHidden: false,
    hiddenBlockIds: [],
    heldDates: [],
    ...over,
  })
  const startsAt = (rows: GenerationPlan['rows'], visibility: string) =>
    rows.filter((row) => row.visibility === visibility).map(({ startAt }) => startAt!.toISOString())

  beforeEach(() => {
    vi.clearAllMocks()
    claimEverySeries()
    vi.useFakeTimers({ now: NOW })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('holds the session a choice names, and no other', async () => {
    const plan = await planSeriesGeneration(makeSeriesRow(RULE), NOW, undefined, {
      sharingChoices: [choice()],
    })

    expect(startsAt(plan.rows, 'private')).toEqual([TUESDAY])
    expect(startsAt(plan.rows, 'public').length).toBeGreaterThan(1)
    expect(plan).not.toHaveProperty('heldDates')
  })

  it('holds the sessions around a date the rule no longer has, and settles them', async () => {
    const wednesday = choice({ originalStartAt: new Date('2026-01-14T09:00:00.000Z') })

    const plan = await planSeriesGeneration(makeSeriesRow(RULE), NOW, undefined, {
      sharingChoices: [wednesday],
    })

    const around = [TUESDAY, '2026-01-20T09:00:00.000Z']
    expect(startsAt(plan.rows, 'private')).toEqual(around)
    expect(plan.heldDates).toEqual(
      new Map([['choice-1', around.map((startAt) => ({ startAt, timeZone: 'UTC', base: OPEN }))]]),
    )
  })

  it('holds nothing around the date of a session that was off the rule', async () => {
    const extra = choice({ originalStartAt: new Date('2026-01-14T09:00:00.000Z'), onRule: false })

    const plan = await planSeriesGeneration(makeSeriesRow(RULE), NOW, undefined, {
      sharingChoices: [extra],
    })

    expect(startsAt(plan.rows, 'private')).toEqual([])
    expect(plan).not.toHaveProperty('heldDates')
  })

  // A save can give a time another number (`renumbered`): a choice keeps the one
  // its session had, and is found by its start first, then by number or clock time.
  it.each([
    ['a time that took another number at the same start', 840, [{ slot: 1, startMinutes: 540 }], 9],
    ['the time left when its own number is gone', 960, [], 16],
    ['its own number at a new start', 960, [{ slot: 1, startMinutes: 840 }], 16],
  ])('with several times a day it holds %s', async (_, startMinutes, slots, hour) => {
    const series = makeSeriesRow({
      ...RULE,
      startMinutes,
      slots: slots.map((slot) => ({ ...slot, durationMin: 60 })),
    })
    const chosen = choice({ seriesSlot: slots.length === 0 ? 1 : 0 })

    const plan = await planSeriesGeneration(series, NOW, undefined, { sharingChoices: [chosen] })

    expect(startsAt(plan.rows, 'private')).toEqual([
      `2026-01-13T${String(hour).padStart(2, '0')}:00:00.000Z`,
    ])
  })

  it('a plan with no choice, or one whose caller applies them afterwards, is the rule’s own', async () => {
    const plain = await planSeriesGeneration(makeSeriesRow(RULE), NOW)
    const afterwards = await planSeriesGeneration(makeSeriesRow(RULE), NOW, undefined, {
      sharingChoices: 'afterwards',
    })

    expect(startsAt(plain.rows, 'private')).toEqual([])
    expect(afterwards).toEqual(plain)
    expect(plain).not.toHaveProperty('heldDates')
  })

  it('the sweep reads the choices of every series at once, and no session’s sharing without one', async () => {
    const series = [makeSeriesRow({ ...RULE, id: 's1' }), makeSeriesRow({ ...RULE, id: 's2' })]
    mockSelectWhere.mockResolvedValueOnce(series)

    await generateEvents('user-123')

    expect(choiceRows.sharingChoicesOf.mock.calls).toEqual([['user-123', series, NOW]])
    expect(choiceRows.storedSessionsOf.mock.calls).toEqual([['user-123', [], NOW]])
  })

  it('the sweep holds each series to its own choices, and settles by its stored sessions', async () => {
    const series = [makeSeriesRow({ ...RULE, id: 's1' }), makeSeriesRow({ ...RULE, id: 's2' })]
    mockSelectWhere.mockResolvedValueOnce(series)
    const past = choice({ originalStartAt: new Date('2026-01-07T09:00:00.000Z') })
    choiceRows.sharingChoicesOf.mockResolvedValueOnce(new Map([['s1', [past]]]))
    const level = { ...OPEN, visibility: 'busy' }
    const before = new Date('2026-01-06T09:00:00.000Z')
    choiceRows.storedSessionsOf.mockResolvedValueOnce(
      new Map([['s1', [{ originalStartAt: before, seriesSlot: 0, level }]]]),
    )
    mockSelectWhere.mockResolvedValueOnce([
      {
        startAt: before,
        endAt: new Date('2026-01-06T10:00:00.000Z'),
        allDay: false,
        fixed: false,
        status: 'pending',
        checkedIn: false,
        seriesId: 's1',
        seriesSlot: 0,
      },
    ])

    await generateEvents('user-123')

    expect(choiceRows.storedSessionsOf).toHaveBeenCalledWith('user-123', [series[0]], NOW)
    const [first, second] = [0, 1].map((index) => mockWriteGuarded.mock.calls[0]![0][index].plan)
    expect(startsAt(first.rows, 'private')).toEqual([TUESDAY])
    expect(first.heldDates.get('choice-1')).toEqual([
      { startAt: before.toISOString(), timeZone: 'UTC', base: level },
      { startAt: TUESDAY, timeZone: 'UTC', base: OPEN },
    ])
    expect(startsAt(second.rows, 'private')).toEqual([])
    expect(second).not.toHaveProperty('heldDates')
  })
})
