import type * as SharingChoices from '@/server/core/sharing-choices'
import type * as SeriesKeep from '@/server/core/series-keep'
import type * as ChoiceRows from '@/server/sharing-choice-rows'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockInsertReturning }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockInsertValues }))

const mockSelectLimit = vi.hoisted(() => vi.fn())
// `for` is the "delete future" batch's lock on the series row (#447), `orderBy`
// the start of the subquery a rule edit's sharing check locks its rows in.
const mockSelectWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    limit: mockSelectLimit,
    for: vi.fn(() => [{ id: 'locked-series' }]),
    orderBy: () => ({ for: () => ({ as: () => ({ changed: 'changed', arrived: 'arrived' }) }) }),
  }),
)
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockUpdateReturning }),
)
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

const mockDeleteReturning = vi.hoisted(() => vi.fn())
const mockDeleteWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockDeleteReturning }),
)
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockDeleteWhere }))

/** What a rule edit's plan answers by default: nothing to insert, and the mark it ends at. */
const PLANNED = vi.hoisted(() => ({
  rows: [] as unknown[],
  generatedThrough: new Date('2026-03-01T00:00:00.000Z'),
}))
const mockPlanSeriesGeneration = vi.hoisted(() => vi.fn())
// db.batch sends its statements as one transaction; here each one simply settles.
const mockBatch = vi.hoisted(() => vi.fn((queries: unknown[]) => Promise.all(queries)))

// Edited plans are read and carried in real Postgres
// (tests/integration/series-replaced.pg.test.ts): no queued read is spent here.
// Whether a rebuild replaces sessions that share less, or were set by hand, is asked
// in real Postgres (tests/integration/session-sharing-by-hand.pg.test.ts): none here.
vi.mock('@/server/core/series-keep', async (original) => ({
  ...(await original<typeof SeriesKeep>()),
  anySession: async () => false,
}))
vi.mock('@/server/core/edited-plans', () => ({
  reachingOwnPlans: async (_current: unknown, _removed: unknown, window: unknown) => window,
  carryEditedPlans: async ({ planned }: { planned: unknown }) => ({ rows: planned, held: [] }),
}))
vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))

vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))

vi.mock('@/db', () => ({
  db: {
    insert: mockInsert,
    select: mockSelect,
    update: mockUpdate,
    delete: mockDelete,
    batch: mockBatch,
  },
}))

vi.mock('@/server/google-import/links', () => ({ isImportedSeries: vi.fn(async () => false) }))
// A delete's own statement for the import: src/server/google-import/merge-links.test.ts.
vi.mock('@/server/google-import/merge-links', () => ({ listAgain: vi.fn() }))
// The person's lock, the first statement of a series delete's batch: its SQL is
// series.sql.test.ts's.
vi.mock('@/server/person-lock', () => ({ lockPerson: () => 'person-lock' }))
// What a save records beside its write is sharing-choices.test.ts's.
vi.mock('@/server/core/sharing-choices', async (original) => ({
  ...(await original<typeof SharingChoices>()),
  openedSharing: vi.fn(async () => null),
}))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    status: 'events.status',
    startAt: 'events.startAt',
    fixed: 'events.fixed',
    remindMinutesBefore: 'events.remindMinutesBefore',
  },
  eventSeries: {
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    fixed: 'eventSeries.fixed',
  },
  calendarPrefs: {
    userId: 'calendarPrefs.userId',
    defaultVisibility: 'calendarPrefs.defaultVisibility',
  },
}))

// Its own tests and the SQL suites hold what the two statements say. Here, where
// a save sends them, each stands for itself in the batch.
const TITLES_STOOD = vi.hoisted(() => ({ op: 'titlesStood' }))
const TITLES_TIGHTENED = vi.hoisted(() => ({ op: 'titlesTightened' }))
const mockTitleSharing = vi.hoisted(() =>
  vi.fn(() => ({ before: [TITLES_STOOD], after: [TITLES_TIGHTENED] })),
)
vi.mock('@/server/core/title-sharing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/title-sharing')>()),
  titleSharing: mockTitleSharing,
}))

vi.mock('drizzle-orm', () => ({
  getTableColumns: vi.fn((table: object) => table),
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  asc: vi.fn((col: unknown) => ({ op: 'asc', col })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  gte: vi.fn((col: unknown, val: unknown) => ({ op: 'gte', col, val })),
  lte: vi.fn((col: unknown, val: unknown) => ({ op: 'lte', col, val })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  not: vi.fn((condition: unknown) => ({ op: 'not', condition })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
  exists: vi.fn((query: unknown) => ({ op: 'exists', query })),
  notExists: vi.fn((query: unknown) => ({ op: 'notExists', query })),
  count: vi.fn(() => ({ op: 'count' })),
  // `as` names a column of a subquery; hidden, so a fragment compares by its text and values.
  sql: Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const fragment = { op: 'sql', text: strings.join('?'), values }
      return Object.defineProperty(fragment, 'as', { value: () => fragment })
    }),
    { raw: (text: string) => ({ op: 'raw', text }) },
  ),
  ne: vi.fn((col: unknown, val: unknown) => ({ op: 'ne', col, val })),
}))

vi.mock('@/server/core/series-merge-sharing', () => ({
  sharingSetMark: vi.fn((userId: string, seriesId: string) => ({ op: 'mark', userId, seriesId })),
  addedSharingSet: vi.fn((userId: string, seriesId: string) => ({
    op: 'addedMark',
    userId,
    seriesId,
  })),
  addedToSeries: vi.fn((userId: string, seriesId: string) => ({
    op: 'addedToSeries',
    userId,
    seriesId,
  })),
  writtenHere: vi.fn((userId: string, seriesId: string) => ({ op: 'written', userId, seriesId })),
}))
// The events added to a series (cybond-specs#46): none here; the core's own
// test (src/server/core/series.test.ts) has them.
vi.mock('@/server/core/series-added-delete', () => ({
  addedAtDelete: vi.fn(async () => ({ count: 0, deletable: 0, kept: [] })),
  deleteWithAdded: vi.fn(),
}))
vi.mock('@/server/generation', () => ({
  planSeriesGeneration: mockPlanSeriesGeneration,
}))
// A rule edit's import reads (#416): no series here is imported. The core's own
// test (src/server/core/series.test.ts) pins what an imported one gets.
// The sharing choices of single sessions (cybond-specs#64): none here; their
// queries are pinned in src/server/sharing-choice-rows.test.ts.
vi.mock('@/server/sharing-choice-rows', async (original) => ({
  ...(await original<typeof ChoiceRows>()),
  sharingChoicesOf: vi.fn(async () => new Map()),
}))
vi.mock('@/server/google-import/skip-slots', () => ({
  importedSkipSlots: vi.fn().mockResolvedValue(new Map()),
  importedFixedRows: vi.fn(async () => []),
  importedAllDaySpans: vi.fn().mockResolvedValue(new Map()),
  linkedStartsAfter: vi.fn().mockResolvedValue(new Set()),
  notLinked: () => ({ op: 'notLinked' }),
  linked: () => ({ op: 'linked' }),
}))
// The check-in conditions (#771): pinned in src/server/check-in-kept.test.ts and
// placed in their statements by the core's own test (src/server/core/series.test.ts).
vi.mock('@/server/check-in-kept', () => ({
  noCheckIn: () => ({ op: 'noCheckIn' }),
  hasCheckIn: () => ({ op: 'hasCheckIn' }),
}))

import {
  countKeptFixedOccurrences,
  createDaySeries,
  createSeries,
  updateSeries,
  deleteSeries,
} from '@/server/actions/series'
import { revalidatePath } from 'next/cache'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/report-error'
import { SERIES_DELETE_FAILED, SERIES_PARTLY_DELETED } from '@/lib/schemas/event-bulk'
import { events, eventSeries, calendarPrefs } from '@/db/schema'
import { eq, exists, gt, or } from 'drizzle-orm'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { sharingSetMark } from '@/server/core/series-merge-sharing'
import { SERIES_STAMP } from '@/server/series-stamp'
import { nextGeneratedThrough, type GenerationWindow } from '@/lib/series-generation'

const OCCURRENCES_UPDATE_ERROR =
  "Couldn't update this series' upcoming events. Save again to retry."
const VALID_ID = '550e8400-e29b-41d4-a716-446655440000'
const OTHER_SERIES_ID = '770e8400-e29b-41d4-a716-446655440002'
/** The series' rule columns: only a rule edit writes them (#922). */
const RULE_COLUMNS: readonly string[] = [
  'freq',
  'weekdays',
  'dayOfMonth',
  'nthOrdinal',
  'nthWeekday',
  'month',
  'startMinutes',
  'durationMin',
  'timeZone',
  'until',
  'dayVariants',
  'slots',
]

const VALID_WEEKLY_CREATE = {
  title: 'Standup',
  freq: 'weekly' as const,
  weekdays: [1, 3, 5],
  startMinutes: 540,
  durationMin: 30,
}

// The rule-edit window for a series with no stored start: the sliding window
// from now (ruleEditWindow, src/lib/series-generation.ts).
const SLIDING_WINDOW = { from: expect.any(Date), to: expect.any(Date) }

function seriesRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: VALID_ID,
    userId: 'user-123',
    dayVariants: [],
    slots: [],
    title: 'Standup',
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    tracked: false,
    fixed: false,
    weeklyTarget: null,
    details: [],
    freq: 'weekly',
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 540,
    durationMin: 30,
    timeZone: null,
    until: null,
    startsAt: null,
    generatedThrough: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

/**
 * A rule edit's rebuild leaves a day that holds a kept fixed occurrence alone
 * (#285), planned before its one write against the rows its DELETE leaves (#295).
 */
const REBUILD = {
  sharingChoices: 'afterwards',
  skipFixedDays: true,
  skipStartedDay: true,
  replacing: { after: expect.any(Date), keepFixed: true, keptStartAtMs: new Set() },
}
/** The same, when the call un-fixes a fixed series: its DELETE takes every upcoming row. */
const REBUILD_ALL = {
  ...REBUILD,
  replacing: { after: expect.any(Date), keepFixed: false, keptStartAtMs: new Set() },
}

/**
 * A create's plan with nothing to insert and the mark generation would end at
 * (`nextGeneratedThrough`), so a case can read the mark the row is stored with.
 */
async function planAsGenerationDoes(
  series: { readonly until: Date | null; readonly generatedThrough: Date | null },
  _now: Date,
  window: GenerationWindow,
): Promise<{ rows: unknown[]; generatedThrough: Date }> {
  return {
    rows: [],
    generatedThrough: nextGeneratedThrough(window, series.until, series.generatedThrough),
  }
}

describe('module export shape', () => {
  it('every export from series is a function (use server contract)', async () => {
    const mod = await import('@/server/actions/series')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('createSeries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInsertReturning.mockResolvedValue([seriesRow()])
    mockPlanSeriesGeneration.mockImplementation(planAsGenerationDoes)
    // Default: the visibility cascade finds no prefs row.
    mockSelectLimit.mockResolvedValue([])
  })

  it('shares no more than the source of a duplicate, here one that is unknown', async () => {
    await createSeries({
      ...VALID_WEEKLY_CREATE,
      visibility: 'public',
      locationVisible: true,
      duplicateOf: 'no-id',
    })

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Standup',
        visibility: 'private',
        locationVisible: false,
        descriptionVisible: false,
      }),
    )
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await createSeries(VALID_WEEKLY_CREATE)

    expect(result).toEqual({ error: 'Unauthorized' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    const result = await createSeries(VALID_WEEKLY_CREATE)

    expect(result).toEqual({ error: 'Too many requests' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('fails OPEN when the rate limiter is unreachable: reports it and still writes', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    mockInsertReturning.mockResolvedValueOnce([seriesRow({ id: 'series-new' })])

    const result = await createSeries(VALID_WEEKLY_CREATE)

    expect(result).toHaveProperty('data')
    expect(mockInsert).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid input and does not insert', async () => {
    const result = await createSeries({ title: '' })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('rejects a weekly series missing weekdays', async () => {
    const result = await createSeries({
      title: 'Bad',
      freq: 'weekly',
      startMinutes: 540,
      durationMin: 30,
    })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('validates, inserts marked through the window, and generates from no mark (#244)', async () => {
    const inserted = seriesRow({ id: 'series-new' })
    mockInsertReturning.mockResolvedValueOnce([inserted])

    const result = await createSeries(VALID_WEEKLY_CREATE)

    expect(mockInsert).toHaveBeenCalledWith(eventSeries)
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-123',
        title: 'Standup',
        freq: 'weekly',
        weekdays: [1, 3, 5],
        generatedThrough: expect.any(Date),
        startsAt: null,
        // #798: a series is tracked unless the input says otherwise.
        tracked: true,
        weeklyTarget: null,
      }),
    )
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.not.objectContaining({ activityId: expect.anything() }),
    )
    // Planned from no mark over the sliding window, then stored with the mark
    // that plan ends at, the row and its occurrences in one batch (#375).
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-123', generatedThrough: null }),
      expect.any(Date),
      { from: expect.any(Date), to: expect.any(Date) },
      { sharingChoices: [] },
    )
    const [, , window] = mockPlanSeriesGeneration.mock.calls[0]! as [
      unknown,
      Date,
      GenerationWindow,
    ]
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ generatedThrough: window.to }),
    )
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(result).toEqual({ data: inserted })
  })

  it('generates from exactly anchorStartAt minus 1 minute', async () => {
    const anchor = new Date('2026-09-03T13:00:00.000Z')
    const expectedMark = new Date(anchor.getTime() - 60_000)
    const inserted = seriesRow({ id: 'series-anchored' })
    mockInsertReturning.mockResolvedValueOnce([inserted])

    await createSeries({ ...VALID_WEEKLY_CREATE, anchorStartAt: anchor.toISOString() })

    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ generatedThrough: expectedMark }),
      expect.any(Date),
      { from: expect.any(Date), to: expect.any(Date) },
      { sharingChoices: [] },
    )
  })

  it('generates from an anchor earlier today, its begun session marked as reminded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-03T15:00:00.000Z'))
    const anchor = new Date('2026-09-03T13:00:00.000Z')
    const later = new Date('2026-09-04T13:00:00.000Z')
    mockPlanSeriesGeneration.mockResolvedValueOnce({
      rows: [{ startAt: anchor }, { startAt: later }],
      generatedThrough: later,
    })

    await createSeries({ ...VALID_WEEKLY_CREATE, anchorStartAt: anchor.toISOString() })
    vi.useRealTimers()

    const [, , window] = mockPlanSeriesGeneration.mock.calls[0]! as [
      unknown,
      Date,
      GenerationWindow,
    ]
    expect(window.from).toEqual(anchor)
    expect(mockInsertValues).toHaveBeenCalledWith([
      { startAt: anchor, reminderSentAt: new Date('2026-09-03T15:00:00.000Z') },
      { startAt: later },
    ])
  })

  it('stores anchorStartAt as the series start (#202)', async () => {
    const anchor = new Date('2026-09-03T13:00:00.000Z')

    await createSeries({ ...VALID_WEEKLY_CREATE, anchorStartAt: anchor.toISOString() })

    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ startsAt: anchor }))
  })

  it('strips anchorStartAt from the inserted row (input-only, not a column)', async () => {
    const anchor = new Date('2026-09-03T13:00:00.000Z')

    await createSeries({ ...VALID_WEEKLY_CREATE, anchorStartAt: anchor.toISOString() })

    const insertedValues = mockInsertValues.mock.calls[0]?.[0] as Record<string, unknown>
    expect(insertedValues).not.toHaveProperty('anchorStartAt')
  })

  it('returns Insert failed when the insert yields no row', async () => {
    mockInsertReturning.mockResolvedValueOnce([])

    const result = await createSeries(VALID_WEEKLY_CREATE)

    expect(result).toEqual({ error: 'Insert failed' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('reads only the visibility cascade — no activity lookup remains (migration 0028)', async () => {
    await createSeries({ ...VALID_WEEKLY_CREATE, activityId: VALID_ID })

    expect(mockSelectFrom).toHaveBeenCalledTimes(1)
    expect(mockSelectFrom).toHaveBeenCalledWith(calendarPrefs)
  })

  it('inserts a tracked series with its weekly target (a habit)', async () => {
    await createSeries({ ...VALID_WEEKLY_CREATE, tracked: true, weeklyTarget: 3 })

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ tracked: true, weeklyTarget: 3 }),
    )
  })

  it('inserts fixed from the payload, defaulting to false', async () => {
    await createSeries({ ...VALID_WEEKLY_CREATE, fixed: true })
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ fixed: true }))

    await createSeries(VALID_WEEKLY_CREATE)
    expect(mockInsertValues).toHaveBeenLastCalledWith(expect.objectContaining({ fixed: false }))
  })

  it('inserts the reminder lead time from the payload, defaulting to null (no reminder)', async () => {
    await createSeries({ ...VALID_WEEKLY_CREATE, remindMinutesBefore: 10 })
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ remindMinutesBefore: 10 }),
    )

    await createSeries(VALID_WEEKLY_CREATE)
    expect(mockInsertValues).toHaveBeenLastCalledWith(
      expect.objectContaining({ remindMinutesBefore: null }),
    )
  })

  it('rejects a lead time that is not one of the offered choices, without inserting', async () => {
    const result = await createSeries({ ...VALID_WEEKLY_CREATE, remindMinutesBefore: 15 })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('generates occurrences from the inserted fixed series (generation stamps its fixed flag)', async () => {
    const inserted = seriesRow({ fixed: true })
    mockInsertReturning.mockResolvedValueOnce([inserted])

    await createSeries({ ...VALID_WEEKLY_CREATE, fixed: true })

    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ fixed: true }),
      expect.any(Date),
      { from: expect.any(Date), to: expect.any(Date) },
      { sharingChoices: [] },
    )
    // No separate occurrence write: the rows are born fixed.
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('inserts the details list, and an empty list when the payload omits it', async () => {
    const details = [{ id: 'n1', kind: 'note', text: 'Bring a towel', shared: true }]
    await createSeries({ ...VALID_WEEKLY_CREATE, details })

    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ details }))

    await createSeries(VALID_WEEKLY_CREATE)

    expect(mockInsertValues).toHaveBeenLastCalledWith(expect.objectContaining({ details: [] }))
  })

  it('drops marks sent on plan items, in the base plan and in a weekday’s own', async () => {
    const item = { id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }
    const block = (stored: unknown) => ({
      id: 'x1',
      kind: 'exercise',
      shared: false,
      plan: { routes: [{ id: 'main', name: 'Main', items: [stored] }] },
    })
    const sent = [block({ ...item, edited: true })]

    const result = await createSeries({
      ...VALID_WEEKLY_CREATE,
      details: sent,
      dayVariants: [{ weekday: 1, details: sent }],
    })

    expect(result).not.toHaveProperty('error')
    const row = mockInsertValues.mock.calls[0]![0] as Record<string, unknown>
    expect(row.details).toStrictEqual([block(item)])
    expect(row.dayVariants).toStrictEqual([{ weekday: 1, details: [block(item)] }])
  })

  it('rejects an invalid details list and does not insert', async () => {
    const result = await createSeries({
      ...VALID_WEEKLY_CREATE,
      details: [{ id: 'l1', kind: 'link', label: 'Site', url: 'http://example.com' }],
    })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('inserts weekdays as null for a daily series (no weekdays field)', async () => {
    await createSeries({
      title: 'Standup',
      freq: 'daily',
      startMinutes: 540,
      durationMin: 30,
    })

    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ weekdays: null }))
  })

  describe('visibility cascade (V3)', () => {
    it('uses the explicit visibility and detail flags when all are provided, skipping the prefs lookup', async () => {
      const result = await createSeries({
        ...VALID_WEEKLY_CREATE,
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: false,
      })

      expect(mockSelect).not.toHaveBeenCalled()
      expect(mockInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: 'public' }),
      )
      expect(result).toEqual({ data: seriesRow() })
    })

    it('falls back to calendarPrefs.defaultVisibility when visibility is omitted', async () => {
      mockSelectLimit.mockResolvedValueOnce([{ defaultVisibility: 'public' }])

      await createSeries(VALID_WEEKLY_CREATE)

      expect(mockSelectFrom).toHaveBeenCalledWith(calendarPrefs)
      expect(mockInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: 'public' }),
      )
    })

    it('defaults to private when the caller has no calendarPrefs row', async () => {
      mockSelectLimit.mockResolvedValueOnce([])

      await createSeries(VALID_WEEKLY_CREATE)

      expect(mockInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: 'private' }),
      )
    })
  })
})

// ── createDaySeries: a Shift drag across days (cybond-specs#26) ──────────────

const DAY_ANCHOR = '2026-01-05T14:00:00.000Z' // Mon 09:00 New York
const DAY_UNTIL = '2026-01-08T04:59:59.999Z' // Wed 23:59:59.999 New York
const VALID_DAY_SERIES = {
  title: 'Span',
  color: 'violet',
  location: null,
  description: null,
  visibility: 'busy' as const,
  weekdays: [1, 2, 3],
  startMinutes: 540,
  durationMin: 60,
  timeZone: 'America/New_York',
  anchorStartAt: DAY_ANCHOR,
  until: DAY_UNTIL,
}
const MS_PER_DAY = 86_400_000

describe('createDaySeries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInsertReturning.mockResolvedValue([seriesRow()])
    mockPlanSeriesGeneration.mockImplementation(planAsGenerationDoes)
    mockSelectLimit.mockResolvedValue([])
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    expect(await createDaySeries(VALID_DAY_SERIES)).toEqual({ error: 'Unauthorized' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    expect(await createDaySeries(VALID_DAY_SERIES)).toEqual({ error: 'Too many requests' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it.each([
    ['an empty title', { title: '' }],
    ['no weekdays', { weekdays: [] }],
    ['a repeated weekday', { weekdays: [1, 1] }],
    ['an out-of-range weekday', { weekdays: [7] }],
    ['no time zone', { timeZone: undefined }],
    ['an unknown time zone', { timeZone: 'Mars/Olympus' }],
    ['until before the first day', { until: '2026-01-05T13:00:00.000Z' }],
    [
      'a span of a week or more',
      { until: new Date(Date.parse(DAY_ANCHOR) + 7 * MS_PER_DAY).toISOString() },
    ],
    ['no until', { until: undefined }],
    ['a zero duration', { durationMin: 0 }],
  ])('rejects %s and writes nothing', async (_label, patch) => {
    const result = await createDaySeries({ ...VALID_DAY_SERIES, ...patch })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
  })

  it('inserts ONE weekly series for the session user, anchored at the first dragged day', async () => {
    const inserted = seriesRow({ id: 'series-day' })
    mockInsertReturning.mockResolvedValueOnce([inserted])

    // A client-supplied userId is ignored: identity comes from auth() alone.
    const result = await createDaySeries({ ...VALID_DAY_SERIES, userId: 'someone-else' })

    expect(mockInsert).toHaveBeenCalledTimes(1)
    expect(mockInsert).toHaveBeenCalledWith(eventSeries)
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-123',
        title: 'Span',
        color: 'violet',
        visibility: 'busy',
        // #798: a dragged series is tracked, like every new series.
        tracked: true,
        fixed: false,
        weeklyTarget: null,
        freq: 'weekly',
        weekdays: [1, 2, 3],
        dayOfMonth: null,
        startMinutes: 540,
        durationMin: 60,
        timeZone: 'America/New_York',
        until: new Date(DAY_UNTIL),
        // The first dragged start is stored, so a rule edit never regenerates
        // before it (#202).
        startsAt: new Date(DAY_ANCHOR),
        // Stored marked through `until`, where its own generation ends (#244, #375).
        generatedThrough: new Date(DAY_UNTIL),
      }),
    )
    const values = mockInsertValues.mock.calls[0]![0] as Record<string, unknown>
    expect(values).not.toHaveProperty('anchorStartAt')
    expect(result).toEqual({ data: inserted })
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('generates over the dragged span itself, so days already past still appear', async () => {
    const inserted = seriesRow({ id: 'series-day' })
    mockInsertReturning.mockResolvedValueOnce([inserted])

    await createDaySeries(VALID_DAY_SERIES)

    // Planned with the mark at the anchor, though stored marked through `until`.
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ generatedThrough: new Date(Date.parse(DAY_ANCHOR) - 60_000) }),
      expect.any(Date),
      { from: new Date(DAY_ANCHOR), to: new Date(Date.parse(DAY_UNTIL) + 1) },
      { sharingChoices: [] },
    )
  })

  it('follows calendarPrefs.defaultVisibility when visibility is omitted', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      { defaultVisibility: 'public', shareDetailsByDefault: false },
    ])
    await createDaySeries({ ...VALID_DAY_SERIES, visibility: undefined })

    expect(mockSelectFrom).toHaveBeenCalledWith(calendarPrefs)
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'public' }))
  })

  it('returns Insert failed and generates nothing when the insert yields no row', async () => {
    mockInsertReturning.mockResolvedValueOnce([])

    expect(await createDaySeries(VALID_DAY_SERIES)).toEqual({ error: 'Insert failed' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('updateSeries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectLimit.mockResolvedValue([seriesRow()])
    mockUpdateReturning.mockResolvedValue([seriesRow()])
    mockPlanSeriesGeneration.mockResolvedValue(PLANNED)
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await updateSeries({ id: VALID_ID, title: 'New' })

    expect(result).toEqual({ error: 'Unauthorized' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    const result = await updateSeries({ id: VALID_ID, title: 'New' })

    expect(result).toEqual({ error: 'Too many requests' })
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('rejects invalid input (bad uuid) before touching the db', async () => {
    const result = await updateSeries({ id: 'not-a-uuid' })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['an empty title', ''],
    ['a title past the cap', 'a'.repeat(MAX_TITLE_LENGTH + 1)],
  ])('rejects %s on update, as create does, before touching the db', async (_label, title) => {
    const result = await updateSeries({ id: VALID_ID, title })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('returns Not found for a foreign series (ownership on update)', async () => {
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await updateSeries({ id: VALID_ID, title: 'New' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('fill-only edit (title) updates the row, does not delete events, and does not regenerate', async () => {
    const current = seriesRow()
    mockSelectLimit.mockResolvedValueOnce([current])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ title: 'Renamed' })])

    const result = await updateSeries({ id: VALID_ID, title: 'Renamed' })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Renamed', updatedAt: SERIES_STAMP }),
    )
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.not.objectContaining({ generatedThrough: expect.anything() }),
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    expect(result).toEqual({ data: seriesRow({ title: 'Renamed' }) })
  })

  it('saves the "Uses gear" switch on the session user’s series, touching nothing else (#758)', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ usesGear: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ usesGear: false })])

    // A client-supplied userId is ignored: identity comes from auth() alone.
    const result = await updateSeries({ id: VALID_ID, usesGear: false, userId: 'someone-else' })

    expect(result).toEqual({ data: seriesRow({ usesGear: false }) })
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith(eventSeries)
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ usesGear: false }))
    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('userId')
    expect(vi.mocked(eq).mock.calls).toContainEqual([eventSeries.userId, 'user-123'])
    expect(vi.mocked(eq).mock.calls).not.toContainEqual([eventSeries.userId, 'someone-else'])
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
  })

  it('fill-only edit (visibility) updates the row, does not delete events, and does not regenerate (V3)', async () => {
    const current = seriesRow()
    mockSelectLimit.mockResolvedValueOnce([current])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ visibility: 'public' })])

    const result = await updateSeries({ id: VALID_ID, visibility: 'public' })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'public' }))
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.not.objectContaining({ generatedThrough: expect.anything() }),
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    expect(result).toEqual({ data: seriesRow({ visibility: 'public' }) })
  })

  it.each([
    ['visibility', { visibility: 'public' as const }],
    ['whether the place shows', { locationVisible: true }],
    ['whether the description shows', { descriptionVisible: true }],
  ])(
    'marks that its sharing was set when %s changes, in the write’s batch and after it',
    async (_what, sent) => {
      const stored = { visibility: 'private', locationVisible: false, descriptionVisible: false }
      mockSelectLimit.mockResolvedValueOnce([seriesRow(stored)])
      mockBatch.mockClear()

      // The series row, its commit point, then the mark.
      const mark = { op: 'mark', userId: 'user-123', seriesId: VALID_ID }
      const write = expect.not.objectContaining({ op: 'mark' })
      mockUpdateReturning.mockResolvedValueOnce([seriesRow(sent)])
      expect(await updateSeries({ id: VALID_ID, ...sent })).toHaveProperty('data')
      expect(mockBatch.mock.calls).toEqual([[[write, write, mark]]])

      // Shared too, the sessions it opens come before the mark.
      mockBatch.mockClear()
      mockSelectLimit.mockResolvedValueOnce([seriesRow(stored)])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow(sent)])
      const shared = { id: VALID_ID, ...sent, upcomingSharing: 'share' }
      expect(await updateSeries(shared)).toHaveProperty('data')
      expect(mockBatch.mock.calls).toEqual([[[write, write, write, mark]]])
    },
  )

  it('marks no sharing when a save sends the level the series already has', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ visibility: 'private' })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ title: 'Swim' })])

    await updateSeries({ id: VALID_ID, title: 'Swim', visibility: 'private' })

    expect(sharingSetMark).not.toHaveBeenCalled()
  })

  it('fill-only edit (tracking) updates the row, touches no events, and does not regenerate', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ tracked: true, weeklyTarget: 3 })])

    const result = await updateSeries({ id: VALID_ID, tracked: true, weeklyTarget: 3 })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ tracked: true, weeklyTarget: 3 }),
    )
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.not.objectContaining({ generatedThrough: expect.anything() }),
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    expect(result).toEqual({ data: seriesRow({ tracked: true, weeklyTarget: 3 }) })
  })

  it('fixed-only edit updates the row without deleting or regenerating occurrences', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: true })])

    const result = await updateSeries({ id: VALID_ID, fixed: true })

    expect(mockUpdateSet.mock.calls[0]![0]).toEqual(expect.objectContaining({ fixed: true }))
    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('generatedThrough')
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    expect(result).toEqual({ data: seriesRow({ fixed: true }) })
  })

  // Owner ruling: marking a repeating series Fixed fixes the occurrences already
  // on the calendar too — its FUTURE PENDING ones only. The one deliberate
  // exception to the fill-field rule.
  describe('fixed propagation to upcoming occurrences', () => {
    afterEach(() => {
      // Never leak an unconsumed once-value (a failed write) into later tests.
      mockUpdateWhere.mockReset()
      mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
    })

    function whereArgs(callIndex: number): unknown[] {
      const clause = mockUpdateWhere.mock.calls[callIndex]![0] as { op: string; args: unknown[] }
      expect(clause.op).toBe('and')
      return clause.args
    }

    it.each([
      ['fixing', false, true],
      ['un-fixing', true, false],
    ])(
      '%s a series sets the new flag on its future pending occurrences, after the series write',
      async (_name, stored, next) => {
        mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: stored })])
        mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: next })])

        const result = await updateSeries({ id: VALID_ID, fixed: next })

        expect(result).toEqual({ data: seriesRow({ fixed: next }) })
        expect(mockUpdate).toHaveBeenCalledTimes(2)
        expect(mockUpdate.mock.calls[0]![0]).toBe(eventSeries)
        expect(mockUpdate.mock.calls[1]![0]).toBe(events)
        expect(mockUpdateSet.mock.calls[1]![0]).toEqual({
          fixed: next,
          updatedAt: expect.any(Date),
        })
        expect(revalidatePath).toHaveBeenCalledWith('/calendar')
        expect(revalidatePath).toHaveBeenCalledWith('/events')
      },
    )

    it('scopes the occurrence write to this series, the session user, pending, and the future', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: false })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: true })])
      const before = Date.now()

      await updateSeries({ id: VALID_ID, fixed: true })

      const args = whereArgs(1)
      expect(args).toHaveLength(4)
      expect(args).toContainEqual({ op: 'eq', col: events.seriesId, val: VALID_ID })
      expect(args).toContainEqual({ op: 'eq', col: events.userId, val: 'user-123' })
      expect(args).toContainEqual({ op: 'eq', col: events.status, val: 'pending' })
      const future = args.find((arg) => (arg as { op: string }).op === 'gt') as {
        col: unknown
        val: Date
      }
      expect(future.col).toBe(events.startAt)
      expect(future.val.getTime()).toBeGreaterThanOrEqual(before)
    })

    it.each([
      ['unchanged (true → true)', true, { fixed: true, location: 'Gym' }],
      ['unchanged (false → false)', false, { fixed: false, location: 'Gym' }],
      ['omitted', true, { location: 'Gym' }],
    ])('leaves occurrences untouched when fixed is %s', async (_name, stored, change) => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: stored })])

      const result = await updateSeries({ id: VALID_ID, ...change })

      expect(result).toHaveProperty('data')
      expect(mockUpdate).toHaveBeenCalledTimes(1)
      expect(mockUpdate).toHaveBeenCalledWith(eventSeries)
    })

    it('a rule edit that un-fixes rebuilds occurrences from the new series row and frees the kept ones in its batch', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])
      const updatedRow = seriesRow({ fixed: false, startMinutes: 600 })
      mockUpdateReturning.mockResolvedValueOnce([updatedRow])

      const result = await updateSeries({ id: VALID_ID, startMinutes: 600, fixed: false })

      expect(result).toEqual({ data: updatedRow })
      expect(mockDelete).toHaveBeenCalledWith(events)
      // The plan stamps the series' (new) fixed flag onto every rebuilt row.
      expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
        expect.objectContaining({ fixed: false, startMinutes: 600 }),
        expect.any(Date),
        SLIDING_WINDOW,
        REBUILD_ALL,
      )
      // No write after the batch: the series row, then the flag of the
      // occurrences the DELETE keeps (linked to Google, #416), both inside it.
      expect(mockUpdate).toHaveBeenCalledTimes(2)
      expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        fixed: false,
        updatedAt: expect.any(Date),
      })
      // The series row, its commit point (#851), the DELETE, the flag.
      expect(mockBatch.mock.calls[0]![0]).toHaveLength(4)
    })

    it('sends the series flag and its occurrences’ flag in ONE batch (#387)', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: false })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: true })])

      await updateSeries({ id: VALID_ID, fixed: true })

      expect(mockBatch).toHaveBeenCalledTimes(1)
      expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
      expect(mockUpdateSet.mock.calls[0]![0]).toEqual(
        expect.objectContaining({ fixed: true, updatedAt: SERIES_STAMP }),
      )
    })

    it('a failed batch writes neither, puts nothing back, and answers a retry error (#387)', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: false })])
      mockBatch.mockRejectedValueOnce(new Error('db down'))

      const result = await updateSeries({ id: VALID_ID, fixed: false })

      expect(result).toEqual({ error: OCCURRENCES_UPDATE_ERROR })
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledWith(
        { userId: 'user-123', seriesId: VALID_ID, errorName: 'Error', ruleChanged: false },
        'Series occurrences update failed',
      )
      expect(reportError).not.toHaveBeenCalled()
      // The batch's two UPDATEs only: no reverting series write after it.
      expect(mockUpdate).toHaveBeenCalledTimes(2)
      expect(revalidatePath).not.toHaveBeenCalled()
    })
  })

  // Owner-delegated decision (cybond-specs#5): a series' reminder change carries
  // to its future pending occurrences the way `fixed` does, and re-arms them.
  describe('reminder propagation to upcoming occurrences', () => {
    // #490: only rows whose lead time IS DISTINCT FROM the new one are re-armed.
    const REARM_CASE = 'case when ? is distinct from ? then null else ? end'

    afterEach(() => {
      mockUpdateWhere.mockReset()
      mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
    })

    it.each([
      ['set', null, 30],
      ['changed', 10, 60],
      ['cleared', 30, null],
    ])(
      'a %s lead time is written to the future pending occurrences and re-arms them',
      async (_name, stored, next) => {
        mockSelectLimit.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: stored })])
        mockUpdateReturning.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: next })])

        const result = await updateSeries({ id: VALID_ID, remindMinutesBefore: next })

        expect(result).toEqual({ data: seriesRow({ remindMinutesBefore: next }) })
        expect(mockUpdateSet.mock.calls[0]![0]).toEqual(
          expect.objectContaining({ remindMinutesBefore: next }),
        )
        expect(mockUpdate).toHaveBeenCalledTimes(2)
        expect(mockUpdate.mock.calls[1]![0]).toBe(events)
        expect(mockUpdateSet.mock.calls[1]![0]).toEqual({
          remindMinutesBefore: next,
          reminderSentAt: expect.objectContaining({ op: 'sql', text: REARM_CASE }),
          updatedAt: expect.any(Date),
        })
        const clause = mockUpdateWhere.mock.calls[1]![0] as { args: unknown[] }
        expect(clause.args).toContainEqual({ op: 'eq', col: events.seriesId, val: VALID_ID })
        expect(clause.args).toContainEqual({ op: 'eq', col: events.userId, val: 'user-123' })
        expect(clause.args).toContainEqual({ op: 'eq', col: events.status, val: 'pending' })
        expect(mockDelete).not.toHaveBeenCalled()
        expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
      },
    )

    it('carries fixed and the lead time together in ONE occurrence write', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({ fixed: false, remindMinutesBefore: null }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([
        seriesRow({ fixed: true, remindMinutesBefore: 0 }),
      ])

      await updateSeries({ id: VALID_ID, fixed: true, remindMinutesBefore: 0 })

      expect(mockUpdate).toHaveBeenCalledTimes(2)
      expect(mockUpdateSet.mock.calls[1]![0]).toEqual({
        fixed: true,
        remindMinutesBefore: 0,
        reminderSentAt: expect.objectContaining({ op: 'sql', text: REARM_CASE }),
        updatedAt: expect.any(Date),
      })
    })

    it.each([
      ['unchanged', 30, { remindMinutesBefore: 30, location: 'Gym' }],
      ['unchanged null (stored row predates the column)', undefined, { remindMinutesBefore: null }],
      ['omitted', 30, { location: 'Gym' }],
    ])('leaves occurrences untouched when the lead time is %s', async (_name, stored, change) => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: stored })])

      const result = await updateSeries({ id: VALID_ID, ...change })

      expect(result).toHaveProperty('data')
      expect(mockUpdate).toHaveBeenCalledTimes(1)
      expect(mockUpdate).toHaveBeenCalledWith(eventSeries)
    })

    it('keeps the stored lead time when the payload omits it', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: 30 })])

      await updateSeries({ id: VALID_ID, title: 'Run' })

      // Not written: the row's own stands, an edit of it since the read included (#898).
      expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('remindMinutesBefore')
    })

    it('a rule edit that also changes the lead time rebuilds occurrences and re-arms kept ones in its batch (#480)', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: null })])
      const updatedRow = seriesRow({ remindMinutesBefore: 10, startMinutes: 600 })
      mockUpdateReturning.mockResolvedValueOnce([updatedRow])

      await updateSeries({ id: VALID_ID, startMinutes: 600, remindMinutesBefore: 10 })

      expect(mockDelete).toHaveBeenCalledWith(events)
      expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
        expect.objectContaining({ remindMinutesBefore: 10, startMinutes: 600 }),
        expect.any(Date),
        SLIDING_WINDOW,
        REBUILD,
      )
      // The rows the DELETE keeps still carry the old lead time: one statement
      // in the same batch gives them the new one; nothing is written after it.
      expect(mockBatch).toHaveBeenCalledTimes(1)
      expect(mockUpdate).toHaveBeenCalledTimes(2)
      expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        remindMinutesBefore: 10,
        reminderSentAt: null,
        updatedAt: expect.any(Date),
      })
    })

    it('writes the lead time and its carry in ONE batch; a failed one puts nothing back (#387)', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: 10 })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: 60 })])
      mockBatch.mockRejectedValueOnce(new Error('db down'))

      const result = await updateSeries({ id: VALID_ID, remindMinutesBefore: 60 })

      expect(result).toEqual({ error: OCCURRENCES_UPDATE_ERROR })
      expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
      expect(logger.error).toHaveBeenCalledWith(
        { userId: 'user-123', seriesId: VALID_ID, errorName: 'Error', ruleChanged: false },
        'Series occurrences update failed',
      )
      expect(reportError).not.toHaveBeenCalled()
      expect(mockUpdate).toHaveBeenCalledTimes(2)
    })

    it('rejects a lead time that is not one of the offered choices before writing', async () => {
      const result = await updateSeries({ id: VALID_ID, remindMinutesBefore: 5 })

      expect(result).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    })
  })

  describe('fixed guard (cybond-specs#9)', () => {
    it('refuses a rule change on a fixed series, writing nothing', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])

      const result = await updateSeries({ id: VALID_ID, startMinutes: 600 })

      expect(result).toEqual({ error: 'This series is fixed' })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockDelete).not.toHaveBeenCalled()
      expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    })

    it.each([
      ['weekdays', { weekdays: [2] }],
      ['freq', { freq: 'daily' }],
      ['duration', { durationMin: 45 }],
      ['until', { until: new Date('2026-12-31T23:59:59.999Z') }],
    ])('refuses a %s change on a fixed series', async (_name, change) => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])

      expect(await updateSeries({ id: VALID_ID, ...change })).toEqual({
        error: 'This series is fixed',
      })
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('refuses a rule change that keeps fixed:true in the same call', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])

      expect(await updateSeries({ id: VALID_ID, startMinutes: 600, fixed: true })).toEqual({
        error: 'This series is fixed',
      })
    })

    it('allows a rule change that sets fixed:false in the same call, and regenerates', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

      const result = await updateSeries({ id: VALID_ID, startMinutes: 600, fixed: false })

      expect(result).toEqual({ data: seriesRow({ startMinutes: 600 }) })
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ startMinutes: 600, fixed: false }),
      )
      expect(mockPlanSeriesGeneration).toHaveBeenCalled()
      expect(mockBatch).toHaveBeenCalledTimes(1)
    })

    it('allows a fill-only edit of a fixed series', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: true, title: 'Work' })])

      const result = await updateSeries({ id: VALID_ID, title: 'Work' })

      expect(result).toEqual({ data: seriesRow({ fixed: true, title: 'Work' }) })
    })

    it('allows resending the stored rule unchanged on a fixed series', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])

      const result = await updateSeries({
        id: VALID_ID,
        freq: 'weekly',
        weekdays: [1, 3, 5],
        startMinutes: 540,
        durationMin: 30,
        fixed: true,
      })

      expect(result).toHaveProperty('data')
    })

    it('does not guard a series that was not fixed, even when the call fixes it', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: false })])

      const result = await updateSeries({ id: VALID_ID, startMinutes: 600, fixed: true })

      expect(result).toHaveProperty('data')
    })
  })

  it('keeps the stored fixed flag when the payload omits it', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])

    await updateSeries({ id: VALID_ID, title: 'Renamed' })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ title: 'Renamed' }))
    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('fixed')
  })

  it('keeps the stored tracking fields when the payload omits them', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ tracked: true, weeklyTarget: 4 })])

    await updateSeries({ id: VALID_ID, title: 'Renamed' })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ title: 'Renamed' }))
    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('tracked')
    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('weeklyTarget')
  })

  it('fill-only edit (details) replaces the list, touches no events, and does not regenerate', async () => {
    const details = [
      {
        id: 'c1',
        kind: 'checklist',
        label: 'Bring',
        items: [{ id: 'i1', text: 'Mat', done: false }],
        shared: false,
      },
    ]
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])

    await updateSeries({ id: VALID_ID, details })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ details }))
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.not.objectContaining({ generatedThrough: expect.anything() }),
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
  })

  it('keeps the stored Shared of the blocks the save does not name, a weekday’s own too', async () => {
    const note = (id: string, shared: boolean) => ({ id, kind: 'note', text: id, shared })
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({
        freq: 'daily',
        weekdays: null,
        details: [note('n1', false), note('n2', false)],
        dayVariants: [{ weekday: 1, details: [note('n1', true), note('n2', false)] }],
      }),
    ])
    const sent = [note('n1', true), note('n2', true)]

    await updateSeries({
      id: VALID_ID,
      details: sent,
      detailsSharedChanged: ['n2'],
      dayVariants: [
        { weekday: 1, details: [note('n1', false), note('n2', true)] },
        { weekday: 2, details: sent },
        { weekday: 3, details: sent },
        { weekday: 4, title: 'Swim' },
      ],
      dayVariantsSharedChanged: [
        { weekday: 1, ids: [] },
        { weekday: 2, ids: ['n1'] },
      ],
    })

    const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    // Worked out in SQL: `tests/integration/series-sharing-open-form.pg.test.ts`.
    expect(written.details).toMatchObject({ op: 'sql' })
    expect(written.dayVariants).toEqual([
      { weekday: 1, details: [note('n1', true), note('n2', false)] },
      { weekday: 2, details: [note('n1', true), note('n2', false)] },
      { weekday: 3, details: [note('n1', false), note('n2', false)] },
      { weekday: 4, title: 'Swim' },
    ])
    expect(written).not.toHaveProperty('detailsSharedChanged')
    expect(written).not.toHaveProperty('dayVariantsSharedChanged')
  })

  it('keeps the stored Shared of each time of a weekday on its own', async () => {
    const note = (shared: boolean) => ({ id: 'n1', kind: 'note', text: 'n1', shared })
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({
        freq: 'daily',
        weekdays: null,
        details: [note(false)],
        slots: [{ slot: 1, startMinutes: 1200, durationMin: 30 }],
        dayVariants: [
          { weekday: 1, details: [note(true)] },
          { weekday: 1, slot: 1, details: [note(false)] },
        ],
      }),
    ])

    await updateSeries({
      id: VALID_ID,
      dayVariants: [
        { weekday: 1, details: [note(false)] },
        { weekday: 1, slot: 1, details: [note(true)] },
      ],
      dayVariantsSharedChanged: [
        { weekday: 1, ids: [] },
        { weekday: 1, slot: 1, ids: ['n1'] },
      ],
    })

    const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(written.dayVariants).toEqual([
      { weekday: 1, details: [note(true)] },
      { weekday: 1, slot: 1, details: [note(true)] },
    ])
  })

  it('leaves the stored details untouched (not written) when the payload omits them', async () => {
    const stored = [{ id: 'n1', kind: 'note', text: 'Stored' }]
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ details: stored })])

    await updateSeries({ id: VALID_ID, title: 'Renamed' })

    const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(written).toMatchObject({ title: 'Renamed' })
    expect(written).not.toHaveProperty('details')
  })

  describe('and the mark on an item a person set', () => {
    // A save refused before its read leaves its queued row for the next test.
    afterEach(() => {
      mockSelectLimit.mockReset()
    })

    const plank = (holdSec: number) => ({
      id: 'plank',
      name: 'Plank',
      dose: { kind: 'hold', holds: 3, holdSec },
      cues: [],
    })
    const marked = (holdSec: number) => ({ ...plank(holdSec), edited: true })
    const planOf = (item: unknown) => [
      {
        id: 'ex',
        kind: 'exercise',
        shared: false,
        plan: { routes: [{ id: 'main', name: 'Main', items: [item] }] },
      },
    ]

    /** Every list a mocked `sql` value sends as JSON, at any depth. */
    const listsIn = (value: unknown): unknown[] => {
      if (typeof value === 'string' && value.startsWith('[')) return [JSON.parse(value)]
      const { values = [] } = (value ?? {}) as { values?: unknown[] }
      return values.flatMap(listsIn)
    }

    async function save(
      stored: Record<string, unknown>,
      sent: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      mockSelectLimit.mockResolvedValueOnce([seriesRow(stored)])
      const result = await updateSeries({ id: VALID_ID, ...sent })
      expect(result).not.toHaveProperty('error')
      // The row as the save leaves it: a field it leaves unchanged is not written (#898).
      return { ...stored, ...(mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>) }
    }

    it('marks a changed item of the base plan', async () => {
      const written = await save({ details: planOf(plank(30)) }, { details: planOf(plank(45)) })

      expect(written.details).toStrictEqual(planOf(marked(45)))
    })

    it('drops a sent mark and keeps a stored one when the item is the same', async () => {
      const dropped = await save({ details: planOf(plank(30)) }, { details: planOf(marked(30)) })
      expect(dropped.details).toStrictEqual(planOf(plank(30)))

      mockUpdateSet.mockClear()
      const kept = await save({ details: planOf(marked(30)) }, { details: planOf(plank(30)) })
      expect(kept.details).toStrictEqual(planOf(marked(30)))
    })

    it('compares a weekday’s plan with its own stored one, and leaves the unsent weekday', async () => {
      const wednesday = { weekday: 3, details: planOf(marked(20)) }
      const written = await save(
        {
          details: planOf(plank(45)),
          dayVariants: [{ weekday: 1, details: planOf(plank(30)) }, wednesday],
        },
        { dayVariants: [{ weekday: 1, details: planOf(plank(45)) }] },
      )

      // Wednesday's plan is written as the row holds it, over the list the save made.
      expect(listsIn(written.dayVariants)).toContainEqual([
        { weekday: 1, details: planOf(marked(45)) },
        wednesday,
      ])
    })

    it.each([
      ['no variant', []],
      ['a variant without a plan of its own', [{ weekday: 1, title: 'Core' }]],
    ])('compares the plan of a weekday with %s with the base plan', async (_name, dayVariants) => {
      const stored = { details: planOf(plank(30)), dayVariants }

      const same = await save(stored, { dayVariants: [{ weekday: 1, details: planOf(plank(30)) }] })
      expect(same.dayVariants).toStrictEqual([
        expect.objectContaining({ weekday: 1, details: planOf(plank(30)) }),
      ])
      expect(JSON.stringify(same.dayVariants)).not.toContain('edited')

      mockUpdateSet.mockClear()
      const changed = await save(stored, {
        dayVariants: [{ weekday: 1, details: planOf(plank(45)) }],
      })
      expect(changed.dayVariants).toStrictEqual([
        expect.objectContaining({ weekday: 1, details: planOf(marked(45)) }),
      ])
    })
  })

  it('saves an untouched edit of a series whose stored details are invalid', async () => {
    // A duplicate id: the stored list no longer passes detailBlocksSchema.
    const invalid = [
      { id: 'a', kind: 'note', text: 'x' },
      { id: 'a', kind: 'note', text: 'y' },
    ]
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ details: invalid })])

    const result = await updateSeries({ id: VALID_ID, title: 'Renamed' })

    expect(result).not.toHaveProperty('error')
    const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(written).toMatchObject({ title: 'Renamed' })
    expect(written).not.toHaveProperty('details')
  })

  it('rejects an invalid details list before touching the db', async () => {
    const result = await updateSeries({
      id: VALID_ID,
      details: [
        { id: 'a', kind: 'note', text: 'x' },
        { id: 'a', kind: 'note', text: 'y' },
      ],
    })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('clears the weekly target to null when explicitly sent', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ tracked: true, weeklyTarget: 4 })])

    await updateSeries({ id: VALID_ID, weeklyTarget: null })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ weeklyTarget: null }))
  })

  it('updates every fill field + monthly day-mode rule field when all are explicitly provided', async () => {
    const current = seriesRow({ freq: 'daily', weekdays: null })
    mockSelectLimit.mockResolvedValueOnce([current]) // current-row fetch
    const fullEdit = {
      id: VALID_ID,
      title: 'Rent due',
      description: 'Pay landlord',
      location: 'Bank app',
      color: 'red',
      visibility: 'busy' as const,
      tracked: true,
      weeklyTarget: 1,
      freq: 'monthly' as const,
      dayOfMonth: 15,
      startMinutes: 600,
      durationMin: 15,
      until: '2027-01-01T00:00:00.000Z',
    }
    mockUpdateReturning.mockResolvedValueOnce([seriesRow(fullEdit)])

    const result = await updateSeries({ ...fullEdit, upcomingSharing: 'share' })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Rent due',
        description: 'Pay landlord',
        location: 'Bank app',
        color: 'red',
        visibility: 'busy',
        tracked: true,
        weeklyTarget: 1,
        freq: 'monthly',
        dayOfMonth: 15,
        startMinutes: 600,
        durationMin: 15,
        until: new Date('2027-01-01T00:00:00.000Z'),
      }),
    )
    expect(result).toEqual({ data: seriesRow(fullEdit) })
  })

  it('updates nthOrdinal/nthWeekday explicitly (monthly nth-weekday mode)', async () => {
    const current = seriesRow({ freq: 'daily', weekdays: null })
    mockSelectLimit.mockResolvedValueOnce([current])
    const edit = { id: VALID_ID, freq: 'monthly' as const, nthOrdinal: 2, nthWeekday: 3 }
    mockUpdateReturning.mockResolvedValueOnce([seriesRow(edit)])

    await updateSeries(edit)

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ nthOrdinal: 2, nthWeekday: 3 }),
    )
  })

  it('updates month explicitly (yearly mode)', async () => {
    const current = seriesRow({ freq: 'daily', weekdays: null })
    mockSelectLimit.mockResolvedValueOnce([current])
    const edit = { id: VALID_ID, freq: 'yearly' as const, month: 6, dayOfMonth: 15 }
    mockUpdateReturning.mockResolvedValueOnce([seriesRow(edit)])

    await updateSeries(edit)

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ month: 6 }))
  })

  it('fill-only edit (location) on an all-null-rule-fields daily series leaves every rule field unchanged', async () => {
    const current = seriesRow({
      freq: 'daily',
      weekdays: null,
      dayOfMonth: null,
      nthOrdinal: null,
      nthWeekday: null,
      month: null,
      timeZone: null,
      until: null,
      description: null,
      location: null,
      color: null,
    })
    mockSelectLimit.mockResolvedValueOnce([current])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ location: 'Room 2' })])

    const result = await updateSeries({ id: VALID_ID, location: 'Room 2' })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ location: 'Room 2' }))
    // A save that changes no rule writes no rule column, so the row's own stand
    // (#922), and none of its other fields left as read (#898).
    const written = Object.keys(mockUpdateSet.mock.calls[0]![0] as object)
    const untouched = [...RULE_COLUMNS, 'title', 'description', 'color']
    expect(written.filter((key) => untouched.includes(key))).toEqual([])
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    expect(result).toEqual({ data: seriesRow({ location: 'Room 2' }) })
  })

  it('rule edit (weekdays change) sends the rule, the future-pending DELETE and the rebuilt rows in ONE batch (#295)', async () => {
    const current = seriesRow({ weekdays: [1, 3, 5] })
    mockSelectLimit.mockResolvedValueOnce([current])
    // No series is merged into it, and the read of the rows the DELETE is about to remove finds none.
    mockSelectWhere
      .mockReturnValueOnce({ limit: mockSelectLimit })
      .mockReturnValueOnce([])
      .mockReturnValueOnce([])
    const updatedRow = seriesRow({ weekdays: [2, 4] })
    mockUpdateReturning.mockResolvedValueOnce([updatedRow])
    const rebuilt = [{ seriesId: VALID_ID, startAt: new Date('2026-03-03T09:00:00.000Z') }]
    mockPlanSeriesGeneration.mockResolvedValueOnce({ ...PLANNED, rows: rebuilt })

    const result = await updateSeries({ id: VALID_ID, weekdays: [2, 4] })

    // The rows are worked out first, from the row as it will be stored, with
    // the mark reset to the edit window's floor; the stored mark is the plan's.
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ weekdays: [2, 4], generatedThrough: expect.any(Date) }),
      expect.any(Date),
      SLIDING_WINDOW,
      REBUILD,
    )
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ weekdays: [2, 4], generatedThrough: PLANNED.generatedThrough }),
    )
    expect(mockDelete).toHaveBeenCalledWith(events)
    expect(vi.mocked(eq).mock.calls).toContainEqual([events.seriesId, VALID_ID])
    expect(vi.mocked(eq).mock.calls).toContainEqual([events.status, 'pending'])
    expect(vi.mocked(gt).mock.calls).toContainEqual([events.startAt, expect.any(Date)])
    expect(mockInsert).toHaveBeenCalledWith(events)
    expect(mockInsertValues).toHaveBeenCalledWith(rebuilt)
    // One batch: the series row, its commit point (#851), the check of the
    // sharing read, the DELETE, the INSERT. Nothing is written by generation.
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(5)
    expect(result).toEqual({ data: updatedRow })
  })

  it('a rule edit whose batch fails has written nothing: no revert, no revalidation, a retry error (#295)', async () => {
    mockBatch.mockRejectedValueOnce(new Error('db down'))

    const result = await updateSeries({ id: VALID_ID, startMinutes: 600 })

    expect(result).toEqual({ error: OCCURRENCES_UPDATE_ERROR })
    // The batch's own series write is the only one: nothing to put back.
    expect(mockUpdateSet).toHaveBeenCalledTimes(1)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('rule edit (freq change, daily → weekly) also deletes future-pending-only and regenerates', async () => {
    // A daily current row carries no weekday/day-of-month/nth fields, so a
    // caller switching it to weekly by supplying `weekdays` alone produces a
    // clean merge (no stale rule-field carryover to conflict with the new
    // freq's superRefine).
    const current = seriesRow({ freq: 'daily', weekdays: null })
    mockSelectLimit.mockResolvedValueOnce([current])
    const updatedRow = seriesRow({ freq: 'weekly', weekdays: [2, 4] })
    mockUpdateReturning.mockResolvedValueOnce([updatedRow])

    const result = await updateSeries({ id: VALID_ID, freq: 'weekly', weekdays: [2, 4] })

    expect(result).toEqual({ data: updatedRow })
    expect(mockDelete).toHaveBeenCalledWith(events)
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ freq: 'weekly', weekdays: [2, 4] }),
      expect.any(Date),
      SLIDING_WINDOW,
      REBUILD,
    )
    // Nothing to rebuild: the batch is the series row, its commit point (#851) and the DELETE.
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('preserves current visibility through a freq-change edit that omits it (V3)', async () => {
    // Visibility is a fill field (like color), not gated by freqChanging the
    // way weekdays/dayOfMonth/nthOrdinal/nthWeekday/month are — it must
    // survive a rule-shape edit unchanged when the payload doesn't touch it,
    // even while the rule-change machinery (delete + regenerate) still fires.
    const current = seriesRow({ freq: 'daily', weekdays: null, visibility: 'public' })
    mockSelectLimit.mockResolvedValueOnce([current])
    const updatedRow = seriesRow({ freq: 'weekly', weekdays: [2, 4], visibility: 'public' })
    mockUpdateReturning.mockResolvedValueOnce([updatedRow])

    const result = await updateSeries({ id: VALID_ID, freq: 'weekly', weekdays: [2, 4] })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ freq: 'weekly', weekdays: [2, 4] }),
    )
    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('visibility')
    expect(mockDelete).toHaveBeenCalledWith(events)
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ visibility: 'public', freq: 'weekly' }),
      expect.any(Date),
      SLIDING_WINDOW,
      REBUILD,
    )
    expect(result).toEqual({ data: updatedRow })
  })

  it('rejects a merged payload missing a required new-freq field and does not write', async () => {
    const current = seriesRow({ freq: 'weekly', weekdays: [1, 3, 5] })
    mockSelectLimit.mockResolvedValueOnce([current])

    // freqChanging clears the stale `weekdays` carryover, but monthly still
    // requires a dayOfMonth or an nth-weekday pair — neither is supplied.
    const result = await updateSeries({ id: VALID_ID, freq: 'monthly' })

    expect(result).toHaveProperty('error')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  describe('freq-change merge semantics', () => {
    it('weekly → monthly with only the new-freq field succeeds (stale weekdays cleared)', async () => {
      const current = seriesRow({ freq: 'weekly', weekdays: [1, 3, 5] })
      mockSelectLimit.mockResolvedValueOnce([current])
      const updatedRow = seriesRow({ freq: 'monthly', weekdays: null, dayOfMonth: 15 })
      mockUpdateReturning.mockResolvedValueOnce([updatedRow])

      const result = await updateSeries({ id: VALID_ID, freq: 'monthly', dayOfMonth: 15 })

      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ freq: 'monthly', weekdays: null, dayOfMonth: 15 }),
      )
      expect(result).toEqual({ data: updatedRow })
    })

    it('a same-freq partial edit still merges unsupplied rule fields from the current row', async () => {
      const current = seriesRow({
        freq: 'monthly',
        weekdays: null,
        dayOfMonth: 15,
        title: 'Rent',
      })
      mockSelectLimit.mockResolvedValueOnce([current])
      const updatedRow = seriesRow({
        freq: 'monthly',
        weekdays: null,
        dayOfMonth: 15,
        title: 'Rent (updated)',
      })
      mockUpdateReturning.mockResolvedValueOnce([updatedRow])

      const result = await updateSeries({ id: VALID_ID, title: 'Rent (updated)' })

      // The unsupplied dayOfMonth is not nulled: no rule column is written at all (#922).
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Rent (updated)' }),
      )
      expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('dayOfMonth')
      expect(mockDelete).not.toHaveBeenCalled()
      expect(result).toEqual({ data: updatedRow })
    })

    it('a freq switch that still supplies a wrong-freq field is rejected by revalidation', async () => {
      const current = seriesRow({ freq: 'weekly', weekdays: [1, 3, 5] })
      mockSelectLimit.mockResolvedValueOnce([current])

      // daily forbids weekdays even when the caller explicitly supplies it.
      const result = await updateSeries({ id: VALID_ID, freq: 'daily', weekdays: [2, 4] })

      expect(result).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    })
  })

  it('returns Not found when the update touches no row (race)', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateSeries({ id: VALID_ID, location: 'Gym' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
  })

  it('rule edit predicate targets only this series (other series rows survive by construction)', async () => {
    const current = seriesRow({ id: OTHER_SERIES_ID, startMinutes: 540 })
    mockSelectLimit.mockResolvedValueOnce([current])
    const updatedRow = seriesRow({ id: OTHER_SERIES_ID, startMinutes: 600 })
    mockUpdateReturning.mockResolvedValueOnce([updatedRow])

    await updateSeries({ id: OTHER_SERIES_ID, startMinutes: 600 })

    expect(vi.mocked(eq).mock.calls).toContainEqual([events.seriesId, OTHER_SERIES_ID])
    expect(vi.mocked(eq).mock.calls.some((call) => call[1] === VALID_ID)).toBe(false)
  })

  describe('stored start floors the rule-edit regeneration (#202)', () => {
    const NOW = new Date('2026-01-01T17:00:00.000Z') // before the dragged Mon–Wed
    const EIGHT_WEEKS_MS = 8 * 7 * MS_PER_DAY

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('regenerates a day series from its first local day, never before it', async () => {
      const dayRow = {
        freq: 'weekly',
        weekdays: [1, 2, 3],
        timeZone: 'America/New_York',
        until: new Date(DAY_UNTIL),
        startsAt: new Date(DAY_ANCHOR),
      }
      mockSelectLimit.mockResolvedValueOnce([seriesRow(dayRow)])
      const updatedRow = seriesRow({ ...dayRow, startMinutes: 480 })
      mockUpdateReturning.mockResolvedValueOnce([updatedRow])

      await updateSeries({ id: VALID_ID, startMinutes: 480 })

      const firstDay = new Date('2026-01-05T05:00:00.000Z') // Mon 00:00 New York
      // The plan starts from the floor (1 ms before it, so a 00:00 first slot
      // stays), never before the first day.
      expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
        expect.objectContaining({
          startMinutes: 480,
          generatedThrough: new Date(firstDay.getTime() - 1),
        }),
        NOW,
        { from: firstDay, to: new Date(firstDay.getTime() + EIGHT_WEEKS_MS) },
        REBUILD,
      )
      // The edit never moves the stored start.
      expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('startsAt')
      expect(mockUpdateSet.mock.calls[0]![0]).toEqual(
        expect.objectContaining({ generatedThrough: PLANNED.generatedThrough }),
      )
    })

    it('regenerates a series with no stored start over the sliding window from now', async () => {
      const updatedRow = seriesRow({ startMinutes: 600 })
      mockUpdateReturning.mockResolvedValueOnce([updatedRow])

      await updateSeries({ id: VALID_ID, startMinutes: 600 })

      expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
        expect.objectContaining({ startMinutes: 600, generatedThrough: NOW }),
        NOW,
        { from: NOW, to: new Date(NOW.getTime() + EIGHT_WEEKS_MS) },
        REBUILD,
      )
    })
  })
})

describe('deleteSeries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDeleteReturning.mockResolvedValue([{ id: VALID_ID }])
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await deleteSeries({ id: VALID_ID, mode: 'keep' })

    expect(result).toEqual({ error: 'Unauthorized' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    const result = await deleteSeries({ id: VALID_ID, mode: 'keep' })

    expect(result).toEqual({ error: 'Too many requests' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('rejects invalid input', async () => {
    const result = await deleteSeries({ id: 'not-a-uuid', mode: 'keep' })

    expect(result).toHaveProperty('error')
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('rejects an invalid mode', async () => {
    const result = await deleteSeries({ id: VALID_ID, mode: 'bogus' })

    expect(result).toHaveProperty('error')
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('mode "keep": deletes only the series row (FK SET NULL unlinks occurrences)', async () => {
    const result = await deleteSeries({ id: VALID_ID, mode: 'keep' })

    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledWith(eventSeries)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(result).toEqual({ data: { success: true } })
  })

  it('mode "deleteFuture": deletes future-pending occurrences, then the series row', async () => {
    const result = await deleteSeries({ id: VALID_ID, mode: 'deleteFuture' })

    expect(mockDelete).toHaveBeenNthCalledWith(1, events)
    expect(mockDelete).toHaveBeenNthCalledWith(2, eventSeries)
    expect(vi.mocked(eq).mock.calls).toContainEqual([events.seriesId, VALID_ID])
    expect(vi.mocked(eq).mock.calls).toContainEqual([events.status, 'pending'])
    expect(vi.mocked(gt).mock.calls).toContainEqual([events.startAt, expect.any(Date)])
    expect(result).toEqual({ data: { success: true } })
  })

  it('mode "deleteFuture": a fixed SERIES’ occurrences go too, the dialog is the confirmation (#256); one fixed on its own stays (#285)', async () => {
    await deleteSeries({ id: VALID_ID, mode: 'deleteFuture' })

    // The occurrences' DELETE takes a row that is not fixed itself, OR any
    // upcoming row once the series row is fixed, and never one a check-in
    // names (#795).
    const notFixedItself = { op: 'eq', col: events.fixed, val: false }
    expect(or).toHaveBeenCalledWith(notFixedItself, { op: 'exists', query: expect.anything() })
    expect(exists).toHaveBeenCalledTimes(1)
    expect(vi.mocked(eq).mock.calls).toContainEqual([eventSeries.fixed, true])
    const [occurrencesWhere] = mockDeleteWhere.mock.calls[0]!
    expect(occurrencesWhere).toEqual({
      op: 'and',
      args: [
        expect.objectContaining({ op: 'and' }),
        expect.objectContaining({ op: 'or' }),
        { op: 'noCheckIn' },
      ],
    })
    const filteredColumns = [...vi.mocked(eq).mock.calls, ...vi.mocked(gt).mock.calls].map(
      ([column]) => column,
    )
    expect(filteredColumns).toEqual(
      expect.arrayContaining([events.seriesId, events.userId, events.status, events.startAt]),
    )
  })

  it('returns Not found when the series does not belong to the user (ownership on delete)', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])

    const result = await deleteSeries({ id: VALID_ID, mode: 'keep' })

    expect(result).toEqual({ error: 'Not found' })
  })

  // #281: the series row's DELETE refused after the occurrences' took rows.
  it('passes on the answer that the upcoming events went and the series stayed', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: 'upcoming-1' }]).mockResolvedValueOnce([])

    const result = await deleteSeries({ id: VALID_ID, mode: 'deleteFuture' })

    expect(result).toEqual({ error: SERIES_PARTLY_DELETED })
  })

  it('answers the retry text, without throwing, when the delete’s batch fails (#494)', async () => {
    mockBatch.mockRejectedValueOnce(new Error('deadlock detected'))

    const result = await deleteSeries({ id: VALID_ID, mode: 'deleteFuture' })

    expect(result).toEqual({ error: SERIES_DELETE_FAILED })
    // The class name only, never the error, and not through reportError.
    expect(logger.error).toHaveBeenCalledWith(
      { userId: 'user-123', seriesId: VALID_ID, errorName: 'Error' },
      'Series delete failed',
    )
    expect(reportError).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('countKeptFixedOccurrences', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns Unauthorized when no session, and reads nothing', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    expect(await countKeptFixedOccurrences({ id: VALID_ID, kind: 'edit' })).toEqual({
      error: 'Unauthorized',
    })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    expect(await countKeptFixedOccurrences({ id: VALID_ID, kind: 'edit' })).toEqual({
      error: 'Too many requests',
    })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('counts for the session user only: a userId in the input is refused', async () => {
    const result = await countKeptFixedOccurrences({
      id: VALID_ID,
      kind: 'edit',
      userId: 'someone-else',
    })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('answers the core’s count for the session user’s series', async () => {
    mockSelectWhere.mockReturnValueOnce({}).mockResolvedValueOnce([{ count: 3 }])

    expect(await countKeptFixedOccurrences({ id: VALID_ID, kind: 'edit' })).toEqual({
      data: { count: 3 },
    })
    expect(vi.mocked(eq).mock.calls).toContainEqual([events.userId, 'user-123'])
  })

  it('passes the delete kind through to the core, and refuses a missing kind', async () => {
    mockSelectWhere.mockReturnValueOnce({}).mockResolvedValueOnce([{ count: 1 }])

    expect(await countKeptFixedOccurrences({ id: VALID_ID, kind: 'delete' })).toEqual({
      data: { count: 1 },
    })
    expect(await countKeptFixedOccurrences({ id: VALID_ID })).toHaveProperty('error')
  })
})
