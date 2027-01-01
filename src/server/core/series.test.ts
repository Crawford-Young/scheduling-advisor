import type * as SharingChoices from '@/server/core/sharing-choices'
import type * as SeriesKeep from '@/server/core/series-keep'
import type * as ChoiceRows from '@/server/sharing-choice-rows'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  MAX_COLOR_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
} from '@/lib/schemas/event'

// The userId-parameter series core (cybond-specs#37): identity is the caller's
// argument, never a session read, and every statement is scoped to it. The
// full series behaviour is pinned through the action wrappers in
// src/server/actions/series.test.ts; these cases pin the core's own contract.

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() => vi.fn())
const mockInsert = vi.hoisted(() => vi.fn())

const mockSelectLimit = vi.hoisted(() => vi.fn())
/** What a `select … for update` stands for in a batch: the row lock, as a value a case can find. */
const SERIES_ROW_LOCK = vi.hoisted(() => [{ id: 'locked-series' }])
const mockSelectFor = vi.hoisted(() => vi.fn())
/** The rows a select awaited without `limit` answers (a rule edit's upcoming rows, cybond-specs#46). */
const mockSelectRows = vi.hoisted(() => vi.fn())
/** The rows a rule edit's sharing check locks in their order, as the subquery it reads them from. */
const mockSelectOrderBy = vi.hoisted(() =>
  vi.fn(() => ({
    for: () => ({ as: () => ({ changed: 'changed', arrived: 'arrived' }) }),
    then: (resolve: (rows: unknown) => unknown) => resolve(mockSelectRows()),
  })),
)
/** A select's WHERE: limited, locked, or awaited as it stands. */
const selectWhereResult = vi.hoisted(() => () => ({
  limit: mockSelectLimit,
  for: mockSelectFor,
  orderBy: mockSelectOrderBy,
  then: (resolve: (rows: unknown) => unknown) => resolve(mockSelectRows()),
}))
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSelectFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())

const mockDeleteReturning = vi.hoisted(() => vi.fn())
const mockDeleteWhere = vi.hoisted(() => vi.fn())
const mockDelete = vi.hoisted(() => vi.fn())

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())
/** The mark a rule edit's plan answers by default, with nothing to insert. */
const PLANNED_MARK = vi.hoisted(() => new Date('2026-03-01T00:00:00.000Z'))
const mockPlanSeriesGeneration = vi.hoisted(() => vi.fn())
// db.batch sends its statements as one transaction; here each one simply settles.
const mockBatch = vi.hoisted(() => vi.fn((queries: unknown[]) => Promise.all(queries)))

// Edited plans are read and carried in real Postgres
// (tests/integration/series-replaced.pg.test.ts): no queued read is spent here.
// Answers a refusal when a test sets one, else passes the planned rows through.
const editedPlans = vi.hoisted(() => ({ refusal: null as object | null }))
// Whether a rebuild replaces sessions that share less, or were set by hand, is asked
// in real Postgres (tests/integration/session-sharing-by-hand.pg.test.ts): none here.
vi.mock('@/server/core/series-keep', async (original) => ({
  ...(await original<typeof SeriesKeep>()),
  anySession: async () => false,
}))
vi.mock('@/server/core/edited-plans', () => ({
  reachingOwnPlans: async (_current: unknown, _removed: unknown, window: unknown) => window,
  carryEditedPlans: async ({ planned }: { planned: unknown }) =>
    editedPlans.refusal === null ? { rows: planned, held: [] } : { refusal: editedPlans.refusal },
}))
vi.mock('@/auth', () => ({ auth: mockAuth }))
// The person's lock, the first statement of a series delete's batch.
const PERSON_LOCK = vi.hoisted(() => 'person-lock')
const mockLockPerson = vi.hoisted(() => vi.fn())
vi.mock('@/server/person-lock', () => ({ lockPerson: mockLockPerson }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/generation', () => ({
  planSeriesGeneration: mockPlanSeriesGeneration,
}))
// The import's own reads (docs/agents/google-import.md): which slots Google
// does not hold, the condition that leaves a linked event out of a DELETE, and
// where the linked events that DELETE keeps stand.
const mockImportedSkipSlots = vi.hoisted(() => vi.fn())
const mockLinkedStartsAfter = vi.hoisted(() => vi.fn())
const NOT_LINKED = vi.hoisted(() => ({ op: 'notLinked' }))
const LINKED = vi.hoisted(() => ({ op: 'linked' }))
// The sharing choices of single sessions (cybond-specs#64): none here; their
// queries are pinned in src/server/sharing-choice-rows.test.ts.
vi.mock('@/server/sharing-choice-rows', async (original) => ({
  ...(await original<typeof ChoiceRows>()),
  sharingChoicesOf: vi.fn(async () => new Map()),
}))
vi.mock('@/server/google-import/skip-slots', () => ({
  importedSkipSlots: mockImportedSkipSlots,
  importedFixedRows: vi.fn(async () => []),
  importedAllDaySpans: vi.fn(async () => new Map()),
  linkedStartsAfter: mockLinkedStartsAfter,
  notLinked: () => NOT_LINKED,
  linked: () => LINKED,
}))
// The check-in conditions (#771), pinned as text in src/server/check-in-kept.test.ts:
// a rule edit's DELETE keeps every row a check-in names.
const NO_CHECK_IN = vi.hoisted(() => ({ op: 'noCheckIn' }))
const HAS_CHECK_IN = vi.hoisted(() => ({ op: 'hasCheckIn' }))
vi.mock('@/server/check-in-kept', () => ({
  noCheckIn: () => NO_CHECK_IN,
  hasCheckIn: () => HAS_CHECK_IN,
}))
vi.mock('@/server/sharing-defaults', () => ({
  resolveSharingFor: vi.fn(async () => ({
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
  })),
}))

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
// What asks for a full list of a merged series' calendars when it is deleted
// (src/server/google-import/merge-links.test.ts), as a value a case can find.
const LIST_AGAIN = vi.hoisted(() => 'list-again')
const mockListAgain = vi.hoisted(() => vi.fn())
vi.mock('@/server/google-import/merge-links', () => ({ listAgain: mockListAgain }))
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
    seriesSlot: 'events.seriesSlot',
    status: 'events.status',
    startAt: 'events.startAt',
    movedFromAt: 'events.movedFromAt',
    endAt: 'events.endAt',
    allDay: 'events.allDay',
    fixed: 'events.fixed',
    remindMinutesBefore: 'events.remindMinutesBefore',
    tracked: 'events.tracked',
  },
  eventSeries: {
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    fixed: 'eventSeries.fixed',
    freq: 'eventSeries.freq',
    weekdays: 'eventSeries.weekdays',
    dayOfMonth: 'eventSeries.dayOfMonth',
    nthOrdinal: 'eventSeries.nthOrdinal',
    nthWeekday: 'eventSeries.nthWeekday',
    month: 'eventSeries.month',
    startMinutes: 'eventSeries.startMinutes',
    durationMin: 'eventSeries.durationMin',
    timeZone: 'eventSeries.timeZone',
    until: 'eventSeries.until',
    dayVariants: 'eventSeries.dayVariants',
    mergedIntoId: 'eventSeries.mergedIntoId',
    title: 'eventSeries.title',
    description: 'eventSeries.description',
    location: 'eventSeries.location',
    color: 'eventSeries.color',
    visibility: 'eventSeries.visibility',
    locationVisible: 'eventSeries.locationVisible',
    descriptionVisible: 'eventSeries.descriptionVisible',
    tracked: 'eventSeries.tracked',
    weeklyTarget: 'eventSeries.weeklyTarget',
    remindMinutesBefore: 'eventSeries.remindMinutesBefore',
    details: 'eventSeries.details',
    slots: 'eventSeries.slots',
  },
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
// The events added to a series (cybond-specs#46): none unless a test says so.
const mockAddedAtDelete = vi.hoisted(() => vi.fn())
const mockDeleteWithAdded = vi.hoisted(() => vi.fn())
vi.mock('@/server/core/series-added-delete', () => ({
  addedAtDelete: mockAddedAtDelete,
  deleteWithAdded: mockDeleteWithAdded,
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
  isNull: vi.fn((col: unknown) => ({ op: 'isNull', col })),
  lte: vi.fn((col: unknown, val: unknown) => ({ op: 'lte', col, val })),
  ne: vi.fn((col: unknown, val: unknown) => ({ op: 'ne', col, val })),
  notExists: vi.fn((query: unknown) => ({ op: 'notExists', query })),
  exists: vi.fn((query: unknown) => ({ op: 'exists', query })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  not: vi.fn((condition: unknown) => ({ op: 'not', condition })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
  notInArray: vi.fn((col: unknown, val: unknown) => ({ op: 'notInArray', col, val })),
  max: vi.fn((col: unknown) => ({ op: 'max', col })),
  count: vi.fn(() => ({ op: 'count' })),
  // `as` names a column of a subquery; hidden, so a fragment compares by its text and values.
  sql: Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const fragment = { op: 'sql', text: strings.join('?'), values }
      return Object.defineProperty(fragment, 'as', { value: () => fragment })
    }),
    { raw: (text: string) => ({ op: 'raw', text }) },
  ),
}))

import { and, or } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { revalidatePath } from 'next/cache'
import { events, eventSeries } from '@/db/schema'
import { logger } from '@/lib/logger'
import { DETAILS_FULL, SERIES_CHANGED, SERIES_MERGED } from '@/lib/refusals'
import { SERIES_DELETE_FAILED, SERIES_PARTLY_DELETED } from '@/lib/schemas/event-bulk'
import { localDayKeys } from '@/lib/series-generation'
import type { WriteOptions } from '@/server/core/events'
import { SERIES_STAMP } from '@/server/series-stamp'
import {
  CREATE_FAILED,
  CREATE_UNCONFIRMED,
  LIST_MERGE_RETRIES,
  SERIES_FIXED,
  countKeptFixedOccurrencesFor,
  countKeptOnEditFor,
  createDaySeriesFor,
  createSeriesFor,
  deleteSeriesFor,
  rebuildSeriesWeekday,
  updateSeriesFor,
} from '@/server/core/series'
import { resolveSharingFor } from '@/server/sharing-defaults'
import { zoneClock } from '@/server/zone-clock'

const USER_B = 'user-b'
const SERIES_ID = '550e8400-e29b-41d4-a716-446655440000'

/** The `and(eq(id), eq(userId))` predicate every series-row statement binds. */
const SERIES_OWNED_BY_B = {
  op: 'and',
  args: [
    { op: 'eq', col: 'eventSeries.id', val: SERIES_ID },
    { op: 'eq', col: 'eventSeries.userId', val: USER_B },
  ],
}
// The caller's series while it stands on its own: never one merged into another (cybond-specs#57).
const STANDING_OF_B = {
  op: 'and',
  args: [SERIES_OWNED_BY_B, { op: 'sql', text: '? is null', values: ['eventSeries.mergedIntoId'] }],
}

/** The future-pending-occurrences predicate, bound to the given user. */
const FUTURE_PENDING_OF_B = {
  op: 'and',
  args: [
    { op: 'eq', col: 'events.seriesId', val: SERIES_ID },
    { op: 'eq', col: 'events.userId', val: USER_B },
    { op: 'eq', col: 'events.status', val: 'pending' },
    { op: 'gt', col: 'events.startAt', val: expect.any(Date) },
  ],
}

/** The fixed series row of this id, as the EXISTS / NOT EXISTS subquery binds it. */
const FIXED_SERIES_OF_B = {
  op: 'and',
  args: [SERIES_OWNED_BY_B, { op: 'eq', col: 'eventSeries.fixed', val: true }],
}

const NOT_FIXED_ITSELF = { op: 'eq', col: 'events.fixed', val: false }

/**
 * The app's "delete future" predicate: upcoming rows, less those fixed on their
 * own and those a check-in names (#795).
 */
const KEPT_OUT_FUTURE_PENDING_OF_B = {
  op: 'and',
  args: [
    FUTURE_PENDING_OF_B,
    { op: 'or', args: [NOT_FIXED_ITSELF, { op: 'exists', query: expect.anything() }] },
    NO_CHECK_IN,
  ],
}

const WEEKLY = {
  title: 'Standup',
  freq: 'weekly' as const,
  weekdays: [1, 3, 5],
  startMinutes: 540,
  durationMin: 30,
}

function seriesRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SERIES_ID,
    userId: USER_B,
    ...WEEKLY,
    description: null,
    location: null,
    dayVariants: [],
    slots: [],
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    remindMinutesBefore: null,
    details: [],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    timeZone: null,
    until: null,
    startsAt: null,
    generatedThrough: null,
    mergedIntoId: null,
    ...overrides,
  }
}

const isNull = (column: string) => ({ op: 'sql', text: '? is null', values: [column] })
/** The title and description of `seriesRow()`, as read: a save's fills rest on them (#898). */
const TEXT_AS_READ = {
  op: 'and',
  args: [
    { op: 'eq', col: 'eventSeries.title', val: WEEKLY.title },
    isNull('eventSeries.description'),
  ],
}

beforeEach(() => {
  // Every mock, its queued once-values and any implementation a case set, back
  // to how it was made; then the defaults the cases share (#281).
  vi.resetAllMocks()
  mockInsertValues.mockReturnValue({ returning: mockInsertReturning })
  mockInsert.mockReturnValue({ values: mockInsertValues })
  mockSelectFor.mockReturnValue(SERIES_ROW_LOCK)
  mockLockPerson.mockReturnValue(PERSON_LOCK)
  mockListAgain.mockReturnValue(LIST_AGAIN)
  mockAddedAtDelete.mockResolvedValue({ count: 0, deletable: 0, kept: [] })
  mockSelectRows.mockReturnValue([])
  mockSelectWhere.mockImplementation(selectWhereResult)
  mockSelectFrom.mockReturnValue({ where: mockSelectWhere })
  mockSelect.mockReturnValue({ from: mockSelectFrom })
  mockSelectLimit.mockResolvedValue([])
  mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
  mockDeleteWhere.mockReturnValue({ returning: mockDeleteReturning })
  mockDelete.mockReturnValue({ where: mockDeleteWhere })
  mockPlanSeriesGeneration.mockResolvedValue({ rows: [], generatedThrough: PLANNED_MARK })
  mockImportedSkipSlots.mockResolvedValue(new Map())
  mockLinkedStartsAfter.mockResolvedValue(new Set())
})

/** What a create's plan answers by default: one row to insert, and the mark it ends at. */
const CREATE_PLAN = {
  rows: [{ title: 'Standup', startAt: new Date('2026-03-02T09:00:00.000Z') }],
  generatedThrough: new Date('2026-04-26T12:00:00.000Z'),
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** The series row a create inserted: the first insert's values. */
function insertedSeries(): Record<string, unknown> {
  expect(mockInsert).toHaveBeenNthCalledWith(1, eventSeries)
  return mockInsertValues.mock.calls[0]![0] as Record<string, unknown>
}

/** The series row a create planned its occurrences from. */
function plannedSeries(): Record<string, unknown> {
  expect(mockPlanSeriesGeneration).toHaveBeenCalledTimes(1)
  return mockPlanSeriesGeneration.mock.calls[0]![0] as Record<string, unknown>
}

describe('createSeriesFor', () => {
  it('inserts under the given userId and generates, without a session or rate limit', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)
    const row = seriesRow()
    mockInsertReturning.mockResolvedValueOnce([row])

    const result = await createSeriesFor(USER_B, WEEKLY)

    expect(result).toEqual({ data: row })
    expect(insertedSeries()).toMatchObject({ userId: USER_B })
    expect(plannedSeries()).toMatchObject({ userId: USER_B })
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('tracks a new series unless the input says otherwise (#798)', async () => {
    mockInsertReturning.mockResolvedValue([seriesRow()])

    await createSeriesFor(USER_B, WEEKLY)
    await createSeriesFor(USER_B, { ...WEEKLY, tracked: false })

    expect(mockInsertValues.mock.calls[0]![0]).toMatchObject({ tracked: true })
    expect(mockInsertValues.mock.calls[1]![0]).toMatchObject({ tracked: false })
  })

  it('validates the input itself: an invalid rule writes nothing', async () => {
    const result = await createSeriesFor(USER_B, { ...WEEKLY, weekdays: [] })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses a title past the event title cap and writes nothing (#423)', async () => {
    const result = await createSeriesFor(USER_B, {
      ...WEEKLY,
      title: 'a'.repeat(MAX_TITLE_LENGTH + 1),
    })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })
})

describe('createDaySeriesFor', () => {
  const DAY_SERIES = {
    title: 'Span',
    weekdays: [1, 2, 3],
    startMinutes: 540,
    durationMin: 60,
    timeZone: 'America/New_York',
    anchorStartAt: '2026-01-05T14:00:00.000Z',
    until: '2026-01-08T04:59:59.999Z',
  }

  it('inserts one weekly series under the given userId', async () => {
    const row = seriesRow({ timeZone: 'America/New_York' })
    mockInsertReturning.mockResolvedValueOnce([row])

    const result = await createDaySeriesFor(USER_B, DAY_SERIES)

    expect(result).toEqual({ data: row })
    expect(insertedSeries()).toMatchObject({ userId: USER_B, freq: 'weekly' })
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('tracks the series, as any new series (#798)', async () => {
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])

    await createDaySeriesFor(USER_B, DAY_SERIES)

    expect(insertedSeries()).toMatchObject({ tracked: true })
  })

  it('refuses a title past the event title cap and writes nothing (#423)', async () => {
    const result = await createDaySeriesFor(USER_B, {
      ...DAY_SERIES,
      title: 'a'.repeat(MAX_TITLE_LENGTH + 1),
    })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('plans the dragged span from the anchor mark and stores the mark the plan ends at', async () => {
    const until = new Date('2026-01-08T04:59:59.999Z')
    mockPlanSeriesGeneration.mockResolvedValueOnce({ rows: [], generatedThrough: until })
    mockInsertReturning.mockResolvedValueOnce([seriesRow({ generatedThrough: until })])

    await createDaySeriesFor(USER_B, DAY_SERIES)

    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ generatedThrough: new Date('2026-01-05T13:59:00.000Z') }),
      expect.any(Date),
      { from: new Date('2026-01-05T14:00:00.000Z'), to: new Date('2026-01-08T05:00:00.000Z') },
      { sharingChoices: [] },
    )
    expect(insertedSeries()).toMatchObject({
      generatedThrough: until,
      startsAt: new Date('2026-01-05T14:00:00.000Z'),
    })
  })

  it('resolves the sharing it is given and plans the row and its events with it', async () => {
    vi.mocked(resolveSharingFor).mockImplementationOnce(async (_userId, input) => ({
      visibility: input.visibility ?? 'private',
      locationVisible: input.locationVisible ?? false,
      descriptionVisible: input.descriptionVisible ?? false,
    }))
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])
    const sharing = { visibility: 'public', locationVisible: true, descriptionVisible: true }

    await createDaySeriesFor(USER_B, { ...DAY_SERIES, ...sharing })

    expect(resolveSharingFor).toHaveBeenLastCalledWith(USER_B, expect.objectContaining(sharing))
    expect(insertedSeries()).toMatchObject(sharing)
    // The events are generated from this row.
    expect(mockPlanSeriesGeneration).toHaveBeenLastCalledWith(
      expect.objectContaining(sharing),
      expect.any(Date),
      expect.anything(),
      { sharingChoices: [] },
    )
  })
})

// #244, #375: the row is visible to the calendar's sweep once it is stored. Stored
// alone, a sweep could fill the span beside this call's own generation, and a
// function killed between the row and its events left a series marked as
// generated with some or none of them. So the occurrences are planned first,
// from a row that exists only here, and the row, with the mark the plan ends
// at, goes in ONE batch with them: no sweep sees one without the other.
describe('createSeriesFor plans its rows, then stores the series and them in one batch (#375)', () => {
  const NOW = new Date('2026-03-01T12:00:00.000Z')
  // Eight weeks on: the sliding window's end.
  const WINDOW = { from: NOW, to: new Date('2026-04-26T12:00:00.000Z') }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('without an anchor: plans the sliding window from no mark', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)

    await createSeriesFor(USER_B, WEEKLY)

    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ generatedThrough: null, startsAt: null }),
      NOW,
      WINDOW,
      { sharingChoices: [] },
    )
  })

  it('with an anchor: plans from the anchor mark, a minute before it', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)
    const anchor = new Date('2026-02-20T09:00:00.000Z')

    await createSeriesFor(USER_B, { ...WEEKLY, anchorStartAt: anchor.toISOString() })

    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({
        generatedThrough: new Date('2026-02-20T08:59:00.000Z'),
        startsAt: anchor,
      }),
      NOW,
      WINDOW,
      { sharingChoices: [] },
    )
  })

  it('plans the very row it stores, under a new id, with the plan’s mark in place of the start mark', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)

    await createSeriesFor(USER_B, { ...WEEKLY, tracked: true, weeklyTarget: 2 })

    const planned = plannedSeries()
    expect(planned.id).toMatch(UUID)
    expect(insertedSeries()).toEqual({
      ...planned,
      generatedThrough: CREATE_PLAN.generatedThrough,
    })
  })

  it('a new id each create', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN).mockResolvedValueOnce(CREATE_PLAN)
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])

    await createSeriesFor(USER_B, WEEKLY)
    await createSeriesFor(USER_B, WEEKLY)

    const [first, second] = mockPlanSeriesGeneration.mock.calls.map(
      ([row]) => (row as { id: string }).id,
    )
    expect(first).toMatch(UUID)
    expect(second).toMatch(UUID)
    expect(first).not.toBe(second)
  })

  it('sends the series row and its planned occurrences as ONE batch, the row first', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)

    await createSeriesFor(USER_B, WEEKLY)

    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(2)
    expect(mockInsert).toHaveBeenNthCalledWith(1, eventSeries)
    expect(mockInsert).toHaveBeenNthCalledWith(2, events)
    expect(mockInsertValues).toHaveBeenNthCalledWith(2, CREATE_PLAN.rows)
  })

  it('with nothing to generate, the batch is the series row alone', async () => {
    const mark = new Date('2026-06-01T08:59:00.000Z')
    mockPlanSeriesGeneration.mockResolvedValueOnce({ rows: [], generatedThrough: mark })

    await createSeriesFor(USER_B, { ...WEEKLY, anchorStartAt: '2026-06-01T09:00:00.000Z' })

    expect(mockBatch.mock.calls[0]![0]).toHaveLength(1)
    expect(mockInsert).toHaveBeenCalledTimes(1)
    expect(insertedSeries()).toMatchObject({ generatedThrough: mark })
  })

  it('writes the series row once: no mark UPDATE after it, no DELETE', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)

    await createSeriesFor(USER_B, WEEKLY)

    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })
})

// The write is one batch, one transaction on neon-http: a throw anywhere leaves
// nothing behind, so there is nothing to undo and no cleanup that can half-fail.
describe.each([
  ['createSeriesFor', () => createSeriesFor(USER_B, WEEKLY)],
  [
    'createDaySeriesFor',
    () =>
      createDaySeriesFor(USER_B, {
        title: 'Span',
        weekdays: [1, 2, 3],
        startMinutes: 540,
        durationMin: 60,
        timeZone: 'America/New_York',
        anchorStartAt: '2026-01-05T14:00:00.000Z',
        until: '2026-01-08T04:59:59.999Z',
      }),
  ],
])('%s is all or nothing', (_name, create) => {
  const failure = Object.assign(new Error('Failed query: insert ... params: a secret value'), {
    name: 'DrizzleQueryError',
  })

  it('answers the series when the batch lands', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])

    const result = await create()

    expect(result).toEqual({ data: seriesRow() })
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('writes nothing when working out the occurrences throws, and logs it by name', async () => {
    mockPlanSeriesGeneration.mockRejectedValueOnce(failure)

    const result = await create()

    expect(result).toEqual({ error: CREATE_FAILED })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockBatch).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: plannedSeries().id, errorName: 'DrizzleQueryError' },
      'Series create failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
  })

  it('undoes nothing when the batch throws: it rolled back whole', async () => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])
    mockBatch.mockRejectedValueOnce(failure)

    const result = await create()

    expect(result).toEqual({ error: CREATE_FAILED })
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: insertedSeries().id, errorName: 'DrizzleQueryError' },
      'Series create failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
  })
})

// #646: neon-http can lose a batch's reply after the batch committed. The
// client names the new series (one id per open dialog, sent again on a retry),
// so a retry's INSERT conflicts on the stored row and the whole batch rolls
// back: no second series, no second set of occurrences. The create then reads
// the row by id AND owner, and answers it only when it is the create it was
// asked for; another user's row, or another shape, is the old failure.
describe('a series create is safe to retry after a lost reply (#646)', () => {
  const CLIENT_ID = '646e8400-e29b-41d4-a716-446655440646'
  const lostReply = Object.assign(new Error('Failed query: insert ... params: a secret value'), {
    name: 'DrizzleQueryError',
  })
  /** The row a first, committed create of WEEKLY stored, since marked further by a sweep. */
  const STORED = seriesRow({
    id: CLIENT_ID,
    tracked: true,
    usesGear: false,
    importOffsetMin: 0,
    wasImported: false,
    importFrom: null,
    importSkips: null,
    mergedIntoId: null,
    slots: [],
    generatedThrough: new Date('2026-05-01T00:00:00.000Z'),
    createdAt: new Date('2026-03-01T12:00:00.000Z'),
    updatedAt: new Date('2026-03-02T12:00:00.000Z'),
  })

  beforeEach(() => {
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)
  })

  it('plans and stores the series under the id the client sent', async () => {
    mockInsertReturning.mockResolvedValueOnce([STORED])

    const result = await createSeriesFor(USER_B, { ...WEEKLY, id: CLIENT_ID })

    expect(result).toEqual({ data: STORED })
    expect(plannedSeries().id).toBe(CLIENT_ID)
    expect(insertedSeries().id).toBe(CLIENT_ID)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('refuses an id that is not a uuid, writing nothing', async () => {
    const result = await createSeriesFor(USER_B, { ...WEEKLY, id: 'not-a-uuid' })

    expect(result).toEqual({
      error: expect.objectContaining({ fieldErrors: { id: [expect.any(String)] } }),
    })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockBatch).not.toHaveBeenCalled()
  })

  it('a retry whose INSERT meets the stored row answers that row and writes nothing more', async () => {
    mockBatch.mockRejectedValueOnce(lostReply)
    mockSelectLimit.mockResolvedValueOnce([STORED])

    const result = await createSeriesFor(USER_B, { ...WEEKLY, id: CLIENT_ID })

    expect(result).toEqual({ data: STORED })
    // The read names the id and the caller: never another user's row.
    expect(mockSelectWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'eventSeries.id', val: CLIENT_ID },
        { op: 'eq', col: 'eventSeries.userId', val: USER_B },
      ],
    })
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('a batch that committed but lost its reply answers the stored row on the same request', async () => {
    mockBatch.mockRejectedValueOnce(lostReply)
    mockSelectLimit.mockImplementationOnce(async () => [{ ...STORED, id: plannedSeries().id }])

    const result = await createSeriesFor(USER_B, WEEKLY)

    expect(result).toEqual({ data: { ...STORED, id: plannedSeries().id } })
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('an id no row of the caller holds (another user’s, or none) answers the old failure', async () => {
    mockBatch.mockRejectedValueOnce(lostReply)
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await createSeriesFor(USER_B, { ...WEEKLY, id: CLIENT_ID })

    expect(result).toEqual({ error: CREATE_FAILED })
    expect(revalidatePath).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: CLIENT_ID, errorName: 'DrizzleQueryError' },
      'Series create failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
  })

  it.each([
    ['title', { title: 'Another' }],
    ['rule', { weekdays: [2] }],
    ['start', { startsAt: new Date('2026-03-02T09:00:00.000Z') }],
    ['fill field', { details: [{ type: 'note', text: 'x' }] }],
  ])('the caller’s own row under that id with another %s is not this create', async (_, change) => {
    mockBatch.mockRejectedValueOnce(lostReply)
    mockSelectLimit.mockResolvedValueOnce([{ ...STORED, ...change }])

    const result = await createSeriesFor(USER_B, { ...WEEKLY, id: CLIENT_ID })

    expect(result).toEqual({ error: CREATE_FAILED })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a read that fails too gives no answer: nobody knows whether it is stored', async () => {
    mockBatch.mockRejectedValueOnce(lostReply)
    mockSelectLimit.mockRejectedValueOnce(new Error('fetch failed: a secret value'))

    const create = createSeriesFor(USER_B, { ...WEEKLY, id: CLIENT_ID })

    await expect(create).rejects.toThrow(new Error(CREATE_UNCONFIRMED))
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: CLIENT_ID, errorName: 'DrizzleQueryError' },
      'Series create failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
  })

  it('a stored row without the keys the create names as absent is this create', async () => {
    const slot = { slot: 1, startMinutes: 1200, durationMin: 30 }
    mockBatch.mockRejectedValueOnce(lostReply)
    mockSelectLimit.mockResolvedValueOnce([{ ...STORED, slots: [slot] }])

    const result = await createSeriesFor(USER_B, {
      ...WEEKLY,
      id: CLIENT_ID,
      slots: [{ ...slot, title: undefined }],
    })

    expect(result).toEqual({ data: { ...STORED, slots: [slot] } })
  })
})

describe('updateSeriesFor over lists changed since the form opened', () => {
  const note = (id: string): Record<string, unknown> => ({
    id,
    kind: 'note',
    text: 'kept',
    shared: false,
  })
  const theirs = Array.from({ length: 20 }, (_, at) => note(`t${at}`))
  const base = { opened: [], edited: [] }

  it.each([
    ['its own list', { details: [note('mine')], detailsBase: base }],
    [
      'one weekday’s list',
      {
        dayVariants: [{ weekday: 1, details: [note('mine')] }],
        dayVariantsSharedChanged: [{ weekday: 1, ids: [], base }],
      },
    ],
  ])('writes nothing when %s no longer fits', async (_label, change) => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ details: theirs })])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, ...change })

    expect(result).toEqual({ error: DETAILS_FULL })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockBatch).not.toHaveBeenCalled()
  })
})

describe('updateSeriesFor when its list moves before the write', () => {
  const block = { id: 'a', kind: 'note', text: 'typed here', shared: false }
  const save = {
    id: SERIES_ID,
    details: [block],
    detailsBase: { opened: ['a'], edited: ['a'] },
  }
  const commitPoint = new DrizzleQueryError(
    'select 1',
    [],
    Object.assign(new Error('division by zero'), { name: 'NeonDbError', code: '22012' }),
  )
  const read = (): void => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
  }
  /** The read that finds the list moved, the rule and sharing as they were. */
  const listMoved = (): void => {
    mockSelectLimit.mockResolvedValueOnce([{ id: SERIES_ID }])
  }

  it('merges again over the new list and writes', async () => {
    const updated = seriesRow({ details: [block] })
    mockUpdateReturning.mockResolvedValue([updated])
    read()
    listMoved()
    read()
    mockBatch.mockRejectedValueOnce(commitPoint)

    expect(await updateSeriesFor(USER_B, save)).toEqual({ data: updated })
    expect(mockBatch).toHaveBeenCalledTimes(2)
  })

  it('gives the refusal after the last try', async () => {
    read()
    listMoved()
    read()
    listMoved()
    read()
    mockBatch.mockRejectedValue(commitPoint)

    expect(await updateSeriesFor(USER_B, save)).toEqual({ error: SERIES_CHANGED })
    expect(mockBatch).toHaveBeenCalledTimes(3)
  })

  it('does not try again when something else refused the write', async () => {
    read()
    mockSelectLimit.mockResolvedValueOnce([])
    mockBatch.mockRejectedValueOnce(commitPoint)

    expect(await updateSeriesFor(USER_B, save)).toEqual({ error: SERIES_CHANGED })
    expect(mockBatch).toHaveBeenCalledTimes(1)
  })
})

describe('updateSeriesFor', () => {
  it('reads and writes only the given user’s series', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    const updated = seriesRow({ title: 'Daily sync' })
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Daily sync' })

    expect(result).toEqual({ data: updated })
    expect(mockSelectWhere).toHaveBeenCalledWith(SERIES_OWNED_BY_B)
    // The title fills rows, so the write also holds the rule and text as read (#922, #898).
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [SERIES_OWNED_BY_B, expect.objectContaining({ op: 'and' }), TEXT_AS_READ],
    })
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('answers Not found for a series the user does not own, and writes nothing', async () => {
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Mine now' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // cybond-specs#57: every change goes to the series it was merged into.
  it.each([{ title: 'Renamed' }, { color: '#2563eb' }, { durationMin: 45 }])(
    'refuses %j on a series merged into another, and writes nothing',
    async (change) => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ mergedIntoId: 'merged-series' })])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, ...change })

      expect(result).toEqual({ error: SERIES_MERGED })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockBatch).not.toHaveBeenCalled()
    },
  )

  it('answers Not found when a save with no rule finds the series merged since its read', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, color: '#2563eb' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockUpdateWhere).toHaveBeenCalledWith(STANDING_OF_B)
  })

  it('refuses a rule change on a fixed series unless the same call un-fixes it', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(result).toEqual({ error: 'This series is fixed' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('regenerates only the given user’s future pending occurrences on a rule change', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, NO_CHECK_IN],
    })
  })

  it('keeps an occurrence fixed on its own on a rule change: the DELETE’s WHERE excludes it (#285)', async () => {
    const updated = seriesRow({ weekdays: [2, 4] })
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([updated])

    await updateSeriesFor(USER_B, { id: SERIES_ID, weekdays: [2, 4] })

    expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, NO_CHECK_IN],
    })
    // Nothing is read here to decide which rows stay: the one read is the
    // series row, and the other select is the batch's commit point (#851).
    expect(mockSelect).toHaveBeenCalledTimes(2)
    expect(mockSelect).toHaveBeenNthCalledWith(2, { held: expect.objectContaining({ op: 'sql' }) })
    // The rebuild is planned before the write, against the rows the DELETE
    // leaves, and leaves a kept occurrence's day alone.
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ id: SERIES_ID, userId: USER_B, weekdays: [2, 4] }),
      expect.any(Date),
      expect.anything(),
      {
        sharingChoices: 'afterwards',
        skipFixedDays: true,
        skipStartedDay: true,
        replacing: { after: expect.any(Date), keepFixed: true, keptStartAtMs: new Set() },
      },
    )
  })

  it('answers the refusal for edited plans and writes nothing (#1152)', async () => {
    const refusal = { error: 'Would lose plans', editedPlans: [] }
    editedPlans.refusal = refusal
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })
    editedPlans.refusal = null

    expect(result).toEqual(refusal)
    expect(mockBatch).not.toHaveBeenCalled()
  })

  it('writes the rule, the DELETE and the rebuilt rows in ONE batch, with the plan’s mark (#295)', async () => {
    const rows = [{ seriesId: SERIES_ID, userId: USER_B, startAt: new Date('2026-03-03') }]
    mockPlanSeriesGeneration.mockResolvedValueOnce({ rows, generatedThrough: PLANNED_MARK })
    const updated = seriesRow({ startMinutes: 600, generatedThrough: PLANNED_MARK })
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(result).toEqual({ data: updated })
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ startMinutes: 600, generatedThrough: PLANNED_MARK }),
    )
    expect(mockInsertValues).toHaveBeenCalledWith(rows)
    // The plan's reads come first; then one batch: series row, its commit
    // point (#851), the check of the sharing read, DELETE, INSERT.
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(5)
    const order = [
      mockPlanSeriesGeneration,
      mockUpdateReturning,
      mockDeleteWhere,
      mockInsertValues,
      mockBatch,
    ].map((mock) => mock.mock.invocationCallOrder[0]!)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('writes the rule only while the series holds the rule it read, its commit point next (#851)', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ until: new Date('2026-06-01') })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    // Every rule column as read, a NULL one by `is null`, then every column the
    // rebuilt rows are stamped with (#898); never the sweep's
    // `generatedThrough` or `updatedAt` (#446).
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [
        SERIES_OWNED_BY_B,
        {
          op: 'and',
          args: [
            { op: 'eq', col: 'eventSeries.freq', val: 'weekly' },
            { op: 'eq', col: 'eventSeries.weekdays', val: [1, 3, 5] },
            isNull('eventSeries.dayOfMonth'),
            isNull('eventSeries.nthOrdinal'),
            isNull('eventSeries.nthWeekday'),
            isNull('eventSeries.month'),
            { op: 'eq', col: 'eventSeries.startMinutes', val: 540 },
            { op: 'eq', col: 'eventSeries.durationMin', val: 30 },
            isNull('eventSeries.timeZone'),
            { op: 'eq', col: 'eventSeries.until', val: new Date('2026-06-01') },
            { op: 'eq', col: 'eventSeries.dayVariants', val: [] },
            { op: 'eq', col: 'eventSeries.slots', val: [] },
          ],
        },
        {
          op: 'and',
          args: [
            TEXT_AS_READ,
            isNull('eventSeries.location'),
            isNull('eventSeries.color'),
            { op: 'eq', col: 'eventSeries.tracked', val: false },
            isNull('eventSeries.weeklyTarget'),
            { op: 'eq', col: 'eventSeries.fixed', val: false },
            isNull('eventSeries.remindMinutesBefore'),
          ],
        },
        // The planned rows take the sharing read with it.
        {
          op: 'and',
          args: [
            { op: 'eq', col: 'eventSeries.visibility', val: 'private' },
            { op: 'eq', col: 'eventSeries.locationVisible', val: false },
            { op: 'eq', col: 'eventSeries.descriptionVisible', val: false },
            { op: 'eq', col: 'eventSeries.details', val: [] },
          ],
        },
      ],
    })
    // Right after the series row, before any occurrence write: the series row
    // read by id and owner, dividing by zero unless this transaction wrote it.
    const [sent] = mockBatch.mock.calls[0]!
    expect(sent[1]).toBe(mockSelectWhere.mock.results[1]!.value)
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, SERIES_OWNED_BY_B)
    expect(mockSelectFrom).toHaveBeenNthCalledWith(2, eventSeries)
    expect(mockSelect).toHaveBeenNthCalledWith(2, {
      held: {
        op: 'sql',
        text: '1 / (?)::int',
        values: [{ op: 'sql', text: '?.xmin = pg_current_xact_id()::xid', values: [eventSeries] }],
      },
    })
  })

  it('answers a rule changed since the read as a changed series, logged as such (#851)', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockBatch.mockRejectedValueOnce(
      new DrizzleQueryError(
        'select 1',
        [],
        Object.assign(new Error('division by zero'), { name: 'NeonDbError', code: '22012' }),
      ),
    )

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(result).toEqual({ error: SERIES_CHANGED })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'NeonDbError', ruleChanged: true },
      'Series rule edit failed',
    )
  })

  it('answers Not found when the batch’s series write matched no row', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(result).toEqual({ error: 'Not found' })
  })

  it('rebuilds every upcoming occurrence when the same call un-fixes a fixed series', async () => {
    // Un-fixing a series frees its upcoming occurrences (cybond-specs#9), so
    // none of them is fixed on its own when the rule changes in that call.
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, fixed: false })

    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_LINKED, NO_CHECK_IN],
    })
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ fixed: false }),
      expect.any(Date),
      expect.anything(),
      expect.objectContaining({
        replacing: { after: expect.any(Date), keepFixed: false, keptStartAtMs: new Set() },
      }),
    )
  })

  it('still saves other fields of a series whose stored zone predates #299 and keeps that zone', async () => {
    // The old schema stored raw offsets as sent; an edit that does not touch
    // the zone must not be refused for it (the tracked toggle sends only `tracked`).
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ timeZone: '-0500' })])
    const updated = seriesRow({ timeZone: '-0500', tracked: true })
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, tracked: true })

    expect(result).toEqual({ data: updated })
    // Kept by never being written: a save that changes no rule writes no rule column (#922).
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ tracked: true }))
    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('timeZone')
  })

  it('still saves other fields of a series whose stored text is past the caps (#871)', async () => {
    // Form-created series predate the caps; an edit that leaves the text alone must not be refused.
    const long = {
      description: 'd'.repeat(MAX_DESCRIPTION_LENGTH + 1),
      location: 'l'.repeat(MAX_LOCATION_LENGTH + 1),
      color: 'c'.repeat(MAX_COLOR_LENGTH + 1),
    }
    mockSelectLimit.mockResolvedValueOnce([seriesRow(long)])
    const updated = seriesRow({ ...long, tracked: true })
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, tracked: true })

    expect(result).toEqual({ data: updated })
  })

  // #423: the title cap came after some series were stored; a longer stored
  // title must not block an edit that leaves it alone, and is written back as it was.
  describe('a series whose stored title is past the cap (#423)', () => {
    const LEGACY_TITLE_LENGTH = 250
    const legacyTitle = 't'.repeat(LEGACY_TITLE_LENGTH)

    it.each([
      ['a fill-only edit', { tracked: true }],
      ['a weekly target edit', { weeklyTarget: 3 }],
      ['a rule edit', { startMinutes: 600 }],
    ])('still saves %s and leaves the stored title alone', async (_label, patch) => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ title: legacyTitle })])
      const updated = seriesRow({ title: legacyTitle, ...patch })
      mockUpdateReturning.mockResolvedValueOnce([updated])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, ...patch })

      expect(result).toEqual({ data: updated })
      expect(mockUpdateSet).toHaveBeenNthCalledWith(1, expect.objectContaining(patch))
      expect(mockUpdateSet).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.anything() }),
      )
    })

    it('still refuses a sent title past the cap', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ title: legacyTitle })])

      const result = await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        title: 'n'.repeat(MAX_TITLE_LENGTH + 1),
      })

      expect(result).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('saves a sent title at the cap over it', async () => {
      const title = 'n'.repeat(MAX_TITLE_LENGTH)
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ title: legacyTitle })])
      const updated = seriesRow({ title })
      mockUpdateReturning.mockResolvedValueOnce([updated])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, title })

      expect(result).toEqual({ data: updated })
      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ title }))
    })
  })

  it('still refuses a sent description past the cap', async () => {
    const result = await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      description: 'd'.repeat(MAX_DESCRIPTION_LENGTH + 1),
    })

    expect(result).toHaveProperty('error')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('keeps the stored zone when one is sent, and rebuilds nothing for it', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ timeZone: 'America/New_York' })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    const sent = { id: SERIES_ID, title: 'Swim', timeZone: 'Asia/Tokyo' }
    expect(await updateSeriesFor(USER_B, sent)).toHaveProperty('data')

    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('timeZone')
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
  })

  // #934: a monthly series stays monthly while its mode switches, so `freq` is
  // unchanged and the stored mode's fields must not leak into the merged rule.
  describe('a monthly series switching mode, same freq (#934)', () => {
    const MONTHLY_BASE = {
      freq: 'monthly',
      weekdays: null,
      dayOfMonth: null,
      nthOrdinal: null,
      nthWeekday: null,
    }
    const THIRD_FRIDAY = { nthOrdinal: 3, nthWeekday: 5 }

    it('saves "on day N" -> "on the Nth weekday", clearing the day of month', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ ...MONTHLY_BASE, dayOfMonth: 15 })])
      const updated = seriesRow({ ...MONTHLY_BASE, ...THIRD_FRIDAY })
      mockUpdateReturning.mockResolvedValueOnce([updated])

      const result = await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        freq: 'monthly',
        ...THIRD_FRIDAY,
      })

      expect(result).toEqual({ data: updated })
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ dayOfMonth: null, ...THIRD_FRIDAY }),
      )
    })

    it('saves "on the Nth weekday" -> "on day N", clearing the nth fields', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ ...MONTHLY_BASE, ...THIRD_FRIDAY })])
      const updated = seriesRow({ ...MONTHLY_BASE, dayOfMonth: 15 })
      mockUpdateReturning.mockResolvedValueOnce([updated])

      const result = await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        freq: 'monthly',
        dayOfMonth: 15,
      })

      expect(result).toEqual({ data: updated })
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ dayOfMonth: 15, nthOrdinal: null, nthWeekday: null }),
      )
    })

    it('refuses an nth ordinal sent alone on a day-of-month series (a partial pair)', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ ...MONTHLY_BASE, dayOfMonth: 15 })])

      const result = await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        freq: 'monthly',
        nthOrdinal: 3,
      })

      expect(result).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('keeps the stored weekday when an nth-weekday series sends only a new ordinal', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ ...MONTHLY_BASE, ...THIRD_FRIDAY })])
      const updated = seriesRow({ ...MONTHLY_BASE, nthOrdinal: 2, nthWeekday: 5 })
      mockUpdateReturning.mockResolvedValueOnce([updated])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, nthOrdinal: 2 })

      expect(result).toEqual({ data: updated })
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ dayOfMonth: null, nthOrdinal: 2, nthWeekday: 5 }),
      )
    })

    it('still refuses a patch that sends both modes', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ ...MONTHLY_BASE, dayOfMonth: 15 })])

      const result = await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        freq: 'monthly',
        dayOfMonth: 20,
        ...THIRD_FRIDAY,
      })

      expect(result).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    })
  })
})

// cybond-specs#46: day variants are validated against the merged rule, but not
// stored yet; generation reads them first (the follow-up), so a create plans a
// row with none and an edit never writes them.
describe('series day variants: stored, and rebuilt by weekday (cybond-specs#46)', () => {
  /** The `extract(dow …) = w` condition, in the series' zone. */
  function onWeekday(zone: string, weekday: number): unknown {
    return {
      op: 'sql',
      text: expect.stringContaining('extract(dow from'),
      values: [zoneClock(zone)('events.startAt' as never), weekday],
    }
  }
  /** A stored mark: a weekday-scoped rebuild stops there. */
  const STORED = new Date('2026-02-01T00:00:00.000Z')
  /** The edited time's rows (cybond-specs#58): slot 0 on a series with one a day. */
  const OF_BASE_SLOT = { op: 'inArray', col: 'events.seriesSlot', val: [0] }
  /** The rows of a weekday, less those moved there by hand from another. */
  function ofWeekday(zone: string, weekday: number): unknown {
    const cameFrom = {
      op: 'sql',
      text: expect.stringContaining('extract(dow from'),
      values: [zoneClock(zone)('events.movedFromAt' as never), weekday],
    }
    const unmoved = { op: 'isNull', col: 'events.movedFromAt' }
    return { op: 'and', args: [onWeekday(zone, weekday), { op: 'or', args: [unmoved, cameFrom] }] }
  }
  /** What a weekday-scoped rebuild adds to its DELETE: the edited times of that weekday. */
  function scopedTo(zone: string, weekday: number): unknown {
    return { op: 'and', args: [{ op: 'and', args: [ofWeekday(zone, weekday)] }, OF_BASE_SLOT] }
  }
  /** The rows a weekday-scoped rebuild fills: one time of that weekday. */
  function filledAt(zone: string, weekday: number): unknown {
    return {
      op: 'and',
      args: [ofWeekday(zone, weekday), { op: 'eq', col: 'events.seriesSlot', val: 0 }],
    }
  }
  /** What a weekday's fill adds: one time of that weekday. */
  function atBaseSlot(zone: string, weekday: number): unknown {
    return {
      op: 'and',
      args: [onWeekday(zone, weekday), { op: 'eq', col: 'events.seriesSlot', val: 0 }],
    }
  }
  /** The condition that leaves one time of a weekday out, in the series' zone (#888). */
  function offWeekday(zone: string, weekday: number): unknown {
    return { op: 'not', condition: atBaseSlot(zone, weekday) }
  }

  it('a create plans and stores the variants it validates, with no merge target', async () => {
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)
    const dayVariants = [{ weekday: 1, title: 'Legs' }]

    await createSeriesFor(USER_B, { ...WEEKLY, dayVariants })

    expect(plannedSeries()).toEqual(expect.objectContaining({ dayVariants, mergedIntoId: null }))
    expect(insertedSeries()).toEqual(expect.objectContaining({ dayVariants, mergedIntoId: null }))
  })

  it('a create plans and stores no extra slots', async () => {
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)

    await createSeriesFor(USER_B, WEEKLY)

    expect(plannedSeries()).toEqual(expect.objectContaining({ slots: [] }))
    expect(insertedSeries()).toEqual(expect.objectContaining({ slots: [] }))
  })

  it('a create with none stores []', async () => {
    mockInsertReturning.mockResolvedValueOnce([seriesRow()])
    mockPlanSeriesGeneration.mockResolvedValueOnce(CREATE_PLAN)

    await createSeriesFor(USER_B, WEEKLY)

    expect(insertedSeries()).toEqual(expect.objectContaining({ dayVariants: [] }))
  })

  it('refuses sent variants on a day the merged weekly rule does not run, writing nothing', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [{ weekday: 2, title: 'Legs' }],
    })

    expect(result).toHaveProperty('error')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('a weekday edit drops the stored variants of the days it removes, and rebuilds', async () => {
    const stored = [
      { weekday: 1, title: 'Legs' },
      { weekday: 3, title: 'Arms' },
    ]
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ dayVariants: stored })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, weekdays: [1, 5] })

    expect(result).toHaveProperty('data')
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ weekdays: [1, 5], dayVariants: [{ weekday: 1, title: 'Legs' }] }),
    )
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['monthly', { freq: 'monthly', dayOfMonth: 3 }, []],
    ['daily', { freq: 'daily' }, [{ weekday: 3, title: 'Arms' }]],
  ] as const)(
    'a freq edit to %s keeps only the variants its rule can hold',
    async (_, edit, kept) => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({ dayVariants: [{ weekday: 3, title: 'Arms' }] }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, ...edit })

      expect(result).toHaveProperty('data')
      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ dayVariants: kept }))
    },
  )

  it('a variant’s details alone: written with its commit point, nothing rebuilt or filled', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ dayVariants: [{ weekday: 1 }] })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])
    const dayVariants = [
      { weekday: 1, details: [] },
      // The base time, said outright, changes no day's slot.
      { weekday: 3, startMinutes: 540, durationMin: 30 },
    ]

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, dayVariants })

    expect(result).toHaveProperty('data')
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ dayVariants }))
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    // The series row and its commit point (#922): no occurrence write.
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(2)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('keeps the stored details of a weekday sent with keepDetails, never the key itself', async () => {
    const details = [{ id: 'n1', kind: 'note', text: 'Chalk', shared: false }]
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({ dayVariants: [{ weekday: 1, title: 'Legs', details }] }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [
        { weekday: 1, title: 'Hills', details: [], keepDetails: true },
        { weekday: 3, title: 'Arms', keepDetails: true },
      ],
    })

    expect(result).toHaveProperty('data')
    const set = mockUpdateSet.mock.calls[0]![0] as { readonly dayVariants: unknown }
    expect(set.dayVariants).toStrictEqual([
      { weekday: 1, title: 'Hills', details },
      { weekday: 3, title: 'Arms' },
    ])
  })

  it('one weekday’s new time rebuilds that weekday alone, in the series’ zone', async () => {
    const mark = new Date('2026-02-01T00:00:00.000Z')
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({ timeZone: 'Europe/Berlin', generatedThrough: mark }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])
    const dayVariants = [{ weekday: 1, startMinutes: 420 }]

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, dayVariants })

    expect(result).toHaveProperty('data')
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        FUTURE_PENDING_OF_B,
        NOT_FIXED_ITSELF,
        NOT_LINKED,
        NO_CHECK_IN,
        scopedTo('Europe/Berlin', 1),
      ],
    })
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ dayVariants }),
      expect.any(Date),
      expect.anything(),
      expect.objectContaining({ onlyWeekday: 1, skipFixedDays: true, skipStartedDay: true }),
    )
    // The other weekdays keep their rows, so the mark never passes the stored one.
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ dayVariants, generatedThrough: mark }),
    )
  })

  it('a weekday-scoped rebuild gives the weekday’s kept rows the variant’s new title and description', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({ dayVariants: [{ weekday: 1, title: 'Legs', description: 'Squats' }] }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [{ weekday: 1, title: 'Arms', description: null, startMinutes: 420 }],
    })

    expect(mockUpdateSet).toHaveBeenCalledWith({
      title: 'Arms',
      description: null,
      updatedAt: expect.any(Date),
    })
  })

  it('a weekday-scoped rebuild leaves the kept rows’ fill alone where the variant’s is unchanged or unnamed', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({
        dayVariants: [{ weekday: 1, title: 'Legs', description: 'Squats' }],
        generatedThrough: STORED,
      }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [{ weekday: 1, title: 'Legs', startMinutes: 420 }],
    })

    expect(mockUpdateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Legs', updatedAt: expect.any(Date) }),
    )
    expect(mockUpdateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.anything(), updatedAt: expect.any(Date) }),
    )
    expect(mockPlanSeriesGeneration.mock.calls[0]![3]).toHaveProperty('onlyWeekday', 1)
  })

  it('a weekday-scoped rebuild keeps the plan’s mark when it is the earlier one', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({ generatedThrough: new Date('2026-06-01T00:00:00.000Z') }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, { id: SERIES_ID, dayVariants: [{ weekday: 5, durationMin: 50 }] })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ generatedThrough: PLANNED_MARK }),
    )
    expect(mockDeleteWhere).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.arrayContaining([scopedTo('UTC', 5)]) }),
    )
  })

  it('one weekday’s new time on a series never generated rebuilds the whole rule', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ generatedThrough: null })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, { id: SERIES_ID, dayVariants: [{ weekday: 5, durationMin: 50 }] })

    // No stored mark to stop at: the other weekdays are owed rows as much as this one.
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, NO_CHECK_IN],
    })
    expect(mockPlanSeriesGeneration.mock.calls[0]![3]).not.toHaveProperty('onlyWeekday', 5)
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ generatedThrough: PLANNED_MARK }),
    )
  })

  it.each([
    [
      'two weekdays change time',
      {
        dayVariants: [
          { weekday: 1, startMinutes: 420 },
          { weekday: 3, startMinutes: 420 },
        ],
      },
    ],
    [
      'a variant time and tracked change together',
      { dayVariants: [{ weekday: 1, startMinutes: 420 }], tracked: true },
    ],
    ['a removed variant and a base time', { startMinutes: 600 }],
    [
      'a variant time and a new series title',
      { dayVariants: [{ weekday: 1, startMinutes: 420 }], title: 'Training' },
    ],
    [
      'a variant time and another weekday’s new title',
      {
        dayVariants: [
          { weekday: 1, title: 'Legs', startMinutes: 420 },
          { weekday: 3, title: 'Arms' },
        ],
      },
    ],
    [
      'a variant time and a new colour',
      { dayVariants: [{ weekday: 1, startMinutes: 420 }], color: '#336699' },
    ],
    [
      'a variant time and new details',
      {
        dayVariants: [{ weekday: 1, startMinutes: 420 }],
        details: [{ id: 'n1', kind: 'note', text: 'Bring water' }],
      },
    ],
  ])('%s: the whole rule is rebuilt', async (_, edit) => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({ dayVariants: [{ weekday: 1, title: 'Legs' }], generatedThrough: STORED }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, ...edit })

    expect(result).toHaveProperty('data')
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, NO_CHECK_IN],
    })
    expect(mockPlanSeriesGeneration.mock.calls[0]![3]).not.toHaveProperty('onlyWeekday', 1)
  })

  it('removing a variant’s own time rebuilds its weekday', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({ dayVariants: [{ weekday: 3, startMinutes: 420 }], generatedThrough: STORED }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    // The weekday sent bare: its variant goes (#932).
    await updateSeriesFor(USER_B, { id: SERIES_ID, dayVariants: [{ weekday: 3 }] })

    expect(mockPlanSeriesGeneration.mock.calls[0]![3]).toHaveProperty('onlyWeekday', 3)
  })

  it('a weekday-scoped rebuild leaves the rows past the end on the other weekdays', async () => {
    const until = new Date('2026-03-04T12:00:00.000Z')
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ until, generatedThrough: STORED })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [{ weekday: 1, startMinutes: 420 }],
    })

    expect(mockPlanSeriesGeneration.mock.calls[0]![3]).toHaveProperty('onlyWeekday', 1)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, NO_CHECK_IN, scopedTo('UTC', 1)],
    })
  })

  // #888: the DELETE's weekday and the kept rows' fill are read in one zone,
  // the one the rebuild plans in.
  it('a weekday-scoped rebuild reads its weekday and fills it in the same zone', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({
        timeZone: 'America/Chicago',
        dayVariants: [{ weekday: 1, title: 'Legs' }],
        generatedThrough: STORED,
      }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [{ weekday: 1, title: 'Arms', startMinutes: 420 }],
    })

    expect(mockDeleteWhere).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.arrayContaining([scopedTo('America/Chicago', 1)]) }),
    )
    expect(mockUpdateWhere).toHaveBeenLastCalledWith({
      op: 'and',
      args: [
        { op: 'and', args: [FUTURE_PENDING_OF_B] },
        NO_CHECK_IN,
        filledAt('America/Chicago', 1),
      ],
    })
  })

  it('a variant’s title fills the weekday in the series’ own zone, whatever zone is sent', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ timeZone: 'America/Chicago' })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [{ weekday: 1, title: 'Arms' }],
      ...{ timeZone: 'Asia/Tokyo' },
    })

    expect(mockUpdateWhere).toHaveBeenLastCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, atBaseSlot('America/Chicago', 1)],
    })
  })

  // #903 rules on the Events page's Per day fills alone: "Every <Weekday>" from
  // the calendar fills its weekday's kept rows, checked-in ones included, as its
  // title-only edit does (`updateSeriesDayFor`).
  it('"Every <Weekday>"’s rebuild still fills the checked-in rows it keeps', async () => {
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])
    const dayVariants = [{ weekday: 1, title: 'Legs', startMinutes: 420 }]

    // The row as `updateSeriesDayFor` read it: the fields the rebuild reads are all here.
    const current = seriesRow({ generatedThrough: STORED }) as unknown as Parameters<
      typeof rebuildSeriesWeekday
    >[1]

    const result = await rebuildSeriesWeekday(USER_B, current, {
      weekday: 1,
      slot: 0,
      dayVariants,
      fill: { title: 'Legs' },
    })

    expect(result).toHaveProperty('data')
    expect(mockUpdateSet).toHaveBeenLastCalledWith({ title: 'Legs', updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenLastCalledWith({
      op: 'and',
      args: [{ op: 'and', args: [FUTURE_PENDING_OF_B] }, filledAt('UTC', 1)],
    })
  })

  it('refuses a variant time change on a fixed series unless the same save un-fixes it', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])

    const result = await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [{ weekday: 1, startMinutes: 420 }],
    })

    expect(result).toEqual({ error: SERIES_FIXED })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
  describe('a weekday-scoped rebuild reads where the upcoming rows stand first', () => {
    const NOW = new Date('2026-01-05T09:30:00.000Z')
    const STORED_MARK = new Date('2026-02-01T00:00:00.000Z')
    /** Wednesday has its own slot, 10:00 for 45 minutes; Monday only a title. */
    const STORED_VARIANTS = [
      { weekday: 1, title: 'Legs' },
      { weekday: 3, startMinutes: 600, durationMin: 45 },
    ]
    /** Monday's new time, and a new title for its kept rows. */
    const EDIT = {
      id: SERIES_ID,
      dayVariants: [
        { weekday: 1, title: 'Arms', startMinutes: 420 },
        { weekday: 3, startMinutes: 600, durationMin: 45 },
      ],
    }
    const SLOT = (startAt: string, endAt: string | null, allDay = false) => ({
      id: startAt,
      startAt: new Date(startAt),
      endAt: endAt === null ? null : new Date(endAt),
      allDay,
      movedFromAt: null,
      seriesSlot: 0,
      status: 'pending',
      checkedIn: false,
      goes: true,
    })
    /** Rows where the stored rule puts them, read in Berlin (UTC+1, UTC+2 from 29 March). */
    const ON_PATTERN = [
      SLOT('2026-01-12T08:00:00.000Z', '2026-01-12T08:30:00.000Z'),
      SLOT('2026-01-14T09:00:00.000Z', '2026-01-14T09:45:00.000Z'),
      SLOT('2026-01-16T08:00:00.000Z', '2026-01-16T08:30:00.000Z'),
      SLOT('2026-03-30T07:00:00.000Z', '2026-03-30T07:30:00.000Z'),
    ]

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({
          timeZone: 'Europe/Berlin',
          dayVariants: STORED_VARIANTS,
          generatedThrough: STORED_MARK,
        }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    function planned(): { window: unknown; options: Record<string, unknown> } {
      const call = mockPlanSeriesGeneration.mock.calls[0]!
      return { window: call[2], options: call[3] as Record<string, unknown> }
    }

    it('every row on its slot: that weekday alone, planned no further than the stored mark', async () => {
      mockSelectRows.mockReturnValueOnce(ON_PATTERN)

      const result = await updateSeriesFor(USER_B, EDIT)

      expect(result).toHaveProperty('data')
      expect(mockDeleteWhere).toHaveBeenCalledWith({
        op: 'and',
        args: [
          FUTURE_PENDING_OF_B,
          NOT_FIXED_ITSELF,
          NOT_LINKED,
          NO_CHECK_IN,
          scopedTo('Europe/Berlin', 1),
        ],
      })
      expect(planned().options).toHaveProperty('onlyWeekday', 1)
      // The window's end is exclusive and the mark inclusive: a slot on the mark is planned.
      expect(planned().window).toEqual({
        from: NOW,
        to: new Date(STORED_MARK.getTime() + 1),
      })
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ generatedThrough: STORED_MARK }),
      )
    })

    it('a stored mark past the window is planned through, and stays', async () => {
      const mark = new Date('2027-01-01T00:00:00.000Z')
      mockSelectLimit.mockReset().mockResolvedValueOnce([
        seriesRow({
          timeZone: 'Europe/Berlin',
          dayVariants: STORED_VARIANTS,
          generatedThrough: mark,
        }),
      ])
      // The generator's mark is its window's end.
      const windowEnd = new Date(mark.getTime() + 1)
      mockPlanSeriesGeneration.mockResolvedValueOnce({ rows: [], generatedThrough: windowEnd })

      await updateSeriesFor(USER_B, EDIT)

      expect(planned().window).toEqual({ from: NOW, to: windowEnd })
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ generatedThrough: mark }),
      )
    })

    it.each([
      ['an all-day row', SLOT('2026-01-16T08:00:00.000Z', '2026-01-16T08:30:00.000Z', true)],
      ['a row with no end', SLOT('2026-01-16T08:00:00.000Z', null)],
      [
        'a row with no start',
        { ...SLOT('2026-01-16T08:00:00.000Z', null), id: 'dateless', startAt: null },
      ],
      [
        'a row moved to a day the rule skips',
        SLOT('2026-01-13T08:00:00.000Z', '2026-01-13T08:30:00.000Z'),
      ],
      [
        'a row at the series’ time on a day with its own',
        SLOT('2026-01-14T08:00:00.000Z', '2026-01-14T08:30:00.000Z'),
      ],
    ])('%s: that weekday alone still', async (_, row) => {
      mockSelectRows.mockReturnValueOnce([...ON_PATTERN, row])

      const result = await updateSeriesFor(USER_B, EDIT)

      expect(result).toHaveProperty('data')
      expect(mockDeleteWhere).toHaveBeenCalledWith({
        op: 'and',
        args: [
          FUTURE_PENDING_OF_B,
          NOT_FIXED_ITSELF,
          NOT_LINKED,
          NO_CHECK_IN,
          scopedTo('Europe/Berlin', 1),
        ],
      })
      expect(planned().options).toHaveProperty('onlyWeekday', 1)
      expect(planned().window).toEqual({ from: NOW, to: new Date(STORED_MARK.getTime() + 1) })
      expect(mockUpdateSet).toHaveBeenLastCalledWith({ title: 'Arms', updatedAt: NOW })
      expect(mockUpdateWhere).toHaveBeenLastCalledWith({
        op: 'and',
        args: [
          { op: 'and', args: [FUTURE_PENDING_OF_B] },
          NO_CHECK_IN,
          filledAt('Europe/Berlin', 1),
        ],
      })
    })
  })

  // A Per day title or description with no new time (#887 review): the
  // weekday's upcoming pending rows no check-in names take it (#903), in ONE
  // batch with the series row first. The series' own new title fills the
  // same way (#888, below; docs/agents/series-and-habits.md).
  describe('a variant’s new title or description fills its weekday’s upcoming rows', () => {
    /**
     * The batch's statements, in order: the series row, its commit point (a
     * fill is worked out from the rule as read, #922), then the occurrences'.
     */
    function batched(): unknown[] {
      expect(mockBatch).toHaveBeenCalledTimes(1)
      return mockBatch.mock.calls[0]![0] as unknown[]
    }

    /**
     * The batch holds `writes` occurrence writes, of which one at least gives a
     * title, between the two statements that go with a new title.
     */
    function expectRetitled(writes: number): void {
      const sent = batched()
      expect(sent).toHaveLength(writes + 4)
      expect(sent[2]).toBe(TITLES_STOOD)
      expect(sent.at(-1)).toBe(TITLES_TIGHTENED)
    }

    it('a title-only variant edit: the series row, then that weekday’s upcoming rows, one batch', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ timeZone: 'Europe/Berlin' })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])
      const dayVariants = [{ weekday: 1, title: 'Legs' }]

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, dayVariants })

      expect(result).toHaveProperty('data')
      expectRetitled(1)
      expect(mockUpdate).toHaveBeenNthCalledWith(1, eventSeries)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(1, expect.objectContaining({ dayVariants }))
      expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        title: 'Legs',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, atBaseSlot('Europe/Berlin', 1)],
      })
      expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
      expect(mockDelete).not.toHaveBeenCalled()
    })

    it('a description-only variant edit fills the description alone', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({ dayVariants: [{ weekday: 3, title: 'Arms' }] }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        dayVariants: [{ weekday: 3, title: 'Arms', description: 'Curls' }],
      })

      expect(batched()).toHaveLength(3)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        description: 'Curls',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, atBaseSlot('UTC', 3)],
      })
    })

    it('a variant title removed: the weekday’s rows take the series’ own title back', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({ dayVariants: [{ weekday: 1, title: 'Legs', description: 'Squats' }] }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        dayVariants: [{ weekday: 1, description: 'Squats' }],
      })

      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        title: 'Standup',
        updatedAt: expect.any(Date),
      })
    })

    it('two weekdays’ new titles: one statement each, every other weekday untouched', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow()])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        dayVariants: [
          { weekday: 1, title: 'Legs' },
          { weekday: 5, title: 'Arms' },
        ],
      })

      expectRetitled(2)
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, atBaseSlot('UTC', 1)],
      })
      expect(mockUpdateSet).toHaveBeenNthCalledWith(3, {
        title: 'Arms',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(3, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, atBaseSlot('UTC', 5)],
      })
    })

    // #903, owner ruling: "Skip checked-in rows". A Per day fill leaves the
    // upcoming rows a check-in names as they are, as the series' own does (#888).
    it('a Per day fill leaves the upcoming rows a check-in names unchanged (#903)', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ timeZone: 'Europe/Berlin' })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        dayVariants: [{ weekday: 1, title: 'Legs', description: 'Squats' }],
      })

      expectRetitled(1)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        title: 'Legs',
        description: 'Squats',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, atBaseSlot('Europe/Berlin', 1)],
      })
    })

    // #903 (the #902 review): one save renames the series and drops a
    // weekday's own title. That weekday is left out of the base fill, and its
    // own fill gives it the new series title: on its rows no check-in names.
    it('a new series title beside a dropped variant title: neither fill reaches a checked-in row (#903)', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({ dayVariants: [{ weekday: 1, title: 'Legs' }] }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        title: 'Training',
        dayVariants: [{ weekday: 1 }],
      })

      expectRetitled(2)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        title: 'Training',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, atBaseSlot('UTC', 1)],
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(3, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, offWeekday('UTC', 1)],
      })
    })

    it('a variant naming the series’ own title again changes no row', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow()])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        dayVariants: [{ weekday: 1, title: 'Standup' }],
      })

      // The new variant and its commit point (#922), and no occurrence write.
      expect(batched()).toHaveLength(2)
      expect(mockUpdate).toHaveBeenCalledTimes(1)
    })

    // #888, owner ruling: "an Events-page base title/description edit fills
    // upcoming pending rows of the series, like Per day; past and checked-in
    // rows stay unchanged." A weekday whose variant names its own keeps it.
    it('the series’ own new title fills the upcoming rows with no check-in, less own-titled weekdays', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({ timeZone: 'Europe/Berlin', dayVariants: [{ weekday: 1, title: 'Legs' }] }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Training' })

      expect(result).toHaveProperty('data')
      expectRetitled(1)
      expect(mockUpdate).toHaveBeenNthCalledWith(1, eventSeries)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ title: 'Training', updatedAt: SERIES_STAMP }),
      )
      expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        title: 'Training',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, offWeekday('Europe/Berlin', 1)],
      })
      expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
      expect(mockDelete).not.toHaveBeenCalled()
    })

    it('the series’ own new description, with no variants: every upcoming row with no check-in', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ description: 'Old' })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, { id: SERIES_ID, description: null })

      expect(batched()).toHaveLength(3)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        description: null,
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN],
      })
    })

    it('a new title and description, the same weekdays their own: one statement', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow()])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Training', description: 'Warm up' })

      expectRetitled(1)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        title: 'Training',
        description: 'Warm up',
        updatedAt: expect.any(Date),
      })
    })

    it('a new title and description, other weekdays their own: one statement each', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({
          dayVariants: [
            { weekday: 1, title: 'Legs' },
            { weekday: 3, description: 'Curls' },
          ],
        }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Training', description: 'Warm up' })

      expectRetitled(2)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
        title: 'Training',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, offWeekday('UTC', 1)],
      })
      expect(mockUpdateSet).toHaveBeenNthCalledWith(3, {
        description: 'Warm up',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(3, {
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, offWeekday('UTC', 3)],
      })
    })

    it('a new title beside a weekday that gains its own: the weekday takes its own, the rest the series’', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow()])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        title: 'Training',
        dayVariants: [{ weekday: 5, title: 'Long' }],
      })

      expectRetitled(2)
      expect(mockUpdateSet).toHaveBeenCalledWith({ title: 'Long', updatedAt: expect.any(Date) })
      expect(mockUpdateSet).toHaveBeenCalledWith({ title: 'Training', updatedAt: expect.any(Date) })
      expect(mockUpdateWhere).toHaveBeenCalledWith({
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, offWeekday('UTC', 5)],
      })
    })

    it('a series title written again unchanged fills no row', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow()])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Standup', description: null })

      expect(mockBatch).not.toHaveBeenCalled()
      expect(mockUpdate).toHaveBeenCalledTimes(1)
    })

    it('a whole rebuild with a new series title: the kept rows with no check-in take it, last', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ generatedThrough: STORED })])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Training', startMinutes: 600 })

      expect(mockUpdateSet).toHaveBeenLastCalledWith({
        title: 'Training',
        updatedAt: expect.any(Date),
      })
      expect(mockUpdateWhere).toHaveBeenLastCalledWith({
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN],
      })
    })

    // #888: a weekday the save drops from Repeat leaves the rule, and its
    // variant goes with it (`variantsOnRuleDays`), but the rows kept on it
    // (fixed, linked, checked in) keep the title they have.
    it.each([
      ['a weekday dropped from Repeat', { weekdays: [3, 5] }],
      ['a change to monthly', { freq: 'monthly', dayOfMonth: 3 }],
    ] as const)('%s retitles none of that day’s kept rows', async (_, edit) => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({
          dayVariants: [{ weekday: 1, title: 'Legs', description: 'Squats' }],
          generatedThrough: STORED,
        }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, ...edit })

      expect(result).toHaveProperty('data')
      expect(mockUpdateSet).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Standup', updatedAt: expect.any(Date) }),
      )
      expect(mockUpdateSet).not.toHaveBeenCalledWith(
        expect.objectContaining({ description: null, updatedAt: expect.any(Date) }),
      )
    })

    it('with a fixed change: the carry and the fill in the same batch', async () => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow()])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: true })])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        fixed: true,
        dayVariants: [{ weekday: 1, title: 'Legs' }],
      })

      expectRetitled(2)
      expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { fixed: true, updatedAt: expect.any(Date) })
      expect(mockUpdateSet).toHaveBeenNthCalledWith(3, {
        title: 'Legs',
        updatedAt: expect.any(Date),
      })
    })

    it('a whole rebuild gives every weekday’s kept rows its variant’s new title, last', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({ dayVariants: [{ weekday: 1, title: 'Legs' }], generatedThrough: STORED }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        dayVariants: [
          { weekday: 1, title: 'Legs', startMinutes: 420 },
          { weekday: 3, title: 'Arms' },
        ],
      })

      expect(mockPlanSeriesGeneration.mock.calls[0]![3]).not.toHaveProperty('onlyWeekday', 1)
      expect(mockUpdateSet).toHaveBeenLastCalledWith({ title: 'Arms', updatedAt: expect.any(Date) })
      // A checked-in row the DELETE kept keeps its title too (#903).
      expect(mockUpdateWhere).toHaveBeenLastCalledWith({
        op: 'and',
        args: [FUTURE_PENDING_OF_B, NO_CHECK_IN, atBaseSlot('UTC', 3)],
      })
    })

    it('a weekday-scoped rebuild that drops the variant’s title gives the kept rows the series’', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        seriesRow({ dayVariants: [{ weekday: 1, title: 'Legs' }], generatedThrough: STORED }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

      await updateSeriesFor(USER_B, {
        id: SERIES_ID,
        dayVariants: [{ weekday: 1, startMinutes: 420 }],
      })

      expect(mockPlanSeriesGeneration.mock.calls[0]![3]).toHaveProperty('onlyWeekday', 1)
      expect(mockUpdateSet).toHaveBeenLastCalledWith({
        title: 'Standup',
        updatedAt: expect.any(Date),
      })
    })
  })
})

// #932: the Events row's edit dialog sends only the weekdays whose variant it
// changed, a removal as the bare weekday, so a dialog opened before another
// weekday's variant changed puts no old variant back.
describe('updateSeriesFor: sent variants merge by weekday over the stored ones (#932)', () => {
  /** The series row's variants as the save wrote them. */
  function writtenVariants(): unknown {
    return (mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>).dayVariants
  }

  it('keeps the stored variant of a weekday the save does not name', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({
        dayVariants: [
          { weekday: 1, title: 'Legs' },
          { weekday: 3, title: 'Core' },
        ],
      }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [{ weekday: 1, title: 'Hills' }],
    })

    expect(result).toHaveProperty('data')
    expect(writtenVariants()).toEqual([
      { weekday: 1, title: 'Hills' },
      { weekday: 3, title: 'Core' },
    ])
  })

  it('drops the variant of a weekday sent bare, and keeps the others', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({
        dayVariants: [
          { weekday: 1, title: 'Legs' },
          { weekday: 3, title: 'Core' },
        ],
      }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, dayVariants: [{ weekday: 1 }] })

    expect(result).toHaveProperty('data')
    expect(writtenVariants()).toEqual([{ weekday: 3, title: 'Core' }])
  })

  it('writes every sent weekday, in weekday order beside the kept ones', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({ dayVariants: [{ weekday: 3, title: 'Core' }] }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      dayVariants: [
        { weekday: 1, title: 'Hills' },
        { weekday: 5, title: 'Run' },
      ],
    })

    expect(writtenVariants()).toEqual([
      { weekday: 1, title: 'Hills' },
      { weekday: 3, title: 'Core' },
      { weekday: 5, title: 'Run' },
    ])
  })

  it('takes a bare weekday the same save drops from the rule', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({
        dayVariants: [
          { weekday: 1, title: 'Legs' },
          { weekday: 3, title: 'Core' },
        ],
      }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      weekdays: [1, 5],
      dayVariants: [{ weekday: 3 }],
    })

    expect(result).toHaveProperty('data')
    expect(writtenVariants()).toEqual([{ weekday: 1, title: 'Legs' }])
  })
})

describe('updateSeriesFor: the "Uses gear" switch (#758)', () => {
  it.each([true, false])(
    'writes usesGear %s to the given user’s series row alone, as a plain update',
    async (usesGear) => {
      mockSelectLimit.mockResolvedValueOnce([seriesRow({ usesGear: !usesGear })])
      const updated = seriesRow({ usesGear })
      mockUpdateReturning.mockResolvedValueOnce([updated])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, usesGear })

      expect(result).toEqual({ data: updated })
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ usesGear, updatedAt: SERIES_STAMP }),
      )
      expect(mockUpdateWhere).toHaveBeenCalledWith(STANDING_OF_B)
      // One statement on the series row: no occurrence, and never a gear row
      // (switching it off leaves the person's items where they are, under Other).
      expect(mockUpdate).toHaveBeenCalledTimes(1)
      expect(mockUpdate).toHaveBeenCalledWith(eventSeries)
      expect(mockDelete).not.toHaveBeenCalled()
      expect(mockInsert).not.toHaveBeenCalled()
      expect(mockBatch).not.toHaveBeenCalled()
      expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    },
  )

  it('writes nothing to usesGear when the edit does not send it', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ usesGear: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ usesGear: true, title: 'Lift' })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Lift' })

    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('usesGear')
  })

  it('leaves usesGear out of the write when it is already as sent (#898)', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ usesGear: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ usesGear: true, title: 'Lift' })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Lift', usesGear: true })

    expect(mockUpdateSet.mock.calls[0]![0]).not.toHaveProperty('usesGear')
  })

  it('carries usesGear in the series write of a rule change too', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600, usesGear: true })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, usesGear: true })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ startMinutes: 600, usesGear: true }),
    )
  })

  it('refuses a usesGear that is not a boolean, before any read', async () => {
    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, usesGear: 'yes' })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('updateSeriesFor: a rule change on an imported series (#416)', () => {
  const SLOTS = new Set([Date.parse('2026-03-04T09:00:00.000Z')])

  function ruleEdit(input: Record<string, unknown> = { startMinutes: 600 }): Promise<unknown> {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])
    return updateSeriesFor(USER_B, { id: SERIES_ID, ...input })
  }

  it('plans with the slots Google does not hold, read for the given user', async () => {
    mockImportedSkipSlots.mockResolvedValueOnce(
      new Map([
        [SERIES_ID, SLOTS],
        ['another-series', new Set([1])],
      ]),
    )

    await ruleEdit()

    expect(mockImportedSkipSlots).toHaveBeenCalledTimes(1)
    expect(mockImportedSkipSlots).toHaveBeenCalledWith(USER_B, expect.any(Promise))
    expect(mockPlanSeriesGeneration.mock.calls[0]![3]).toEqual({
      sharingChoices: 'afterwards',
      skipFixedDays: true,
      skipStartedDay: true,
      replacing: { after: expect.any(Date), keepFixed: true, keptStartAtMs: new Set() },
      skipStartAtMs: SLOTS,
      skipLocalDays: localDayKeys(null, SLOTS),
    })
  })

  it('plans the rebuild, and keys the skipped slots by their day, in the series’ own zone (#518)', async () => {
    // 03:00 UTC on Mar 4 is 22:00 on Mar 3 in New York.
    const slots = new Set([Date.parse('2026-03-04T03:00:00.000Z')])
    mockImportedSkipSlots.mockResolvedValueOnce(new Map([[SERIES_ID, slots]]))
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ timeZone: 'America/New_York' })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    const [series, , , options] = mockPlanSeriesGeneration.mock.calls[0]!
    expect(series).toMatchObject({ timeZone: 'America/New_York' })
    expect(options.skipLocalDays).toEqual(localDayKeys('America/New_York', slots))
    expect(options.skipLocalDays).not.toEqual(localDayKeys('UTC', slots))
  })

  it('plans with the instants of the linked events its DELETE keeps, read for this user and series', async () => {
    const kept = new Set([Date.parse('2026-03-06T11:00:00.000Z')])
    mockLinkedStartsAfter.mockResolvedValueOnce(kept)

    await ruleEdit()

    expect(mockLinkedStartsAfter).toHaveBeenCalledTimes(1)
    expect(mockLinkedStartsAfter).toHaveBeenCalledWith(USER_B, SERIES_ID, expect.any(Date))
    const { replacing } = mockPlanSeriesGeneration.mock.calls[0]![3]
    expect(replacing.keptStartAtMs).toBe(kept)
    // One `now`: the read looks past the instant the plan and the DELETE look past.
    expect(mockLinkedStartsAfter.mock.calls[0]![2]).toBe(replacing.after)
  })

  it('hands the plan the kept instants when the same call un-fixes the series too', async () => {
    const kept = new Set([Date.parse('2026-03-06T11:00:00.000Z')])
    mockLinkedStartsAfter.mockResolvedValueOnce(kept)
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, fixed: false })

    expect(mockPlanSeriesGeneration.mock.calls[0]![3].replacing).toEqual({
      after: expect.any(Date),
      keepFixed: false,
      keptStartAtMs: kept,
    })
  })

  it('plans a series that is not imported with no skipped slot, as before', async () => {
    mockImportedSkipSlots.mockResolvedValueOnce(new Map([['another-series', SLOTS]]))

    await ruleEdit()

    const options = mockPlanSeriesGeneration.mock.calls[0]![3]
    expect(options.skipStartAtMs).toBeUndefined()
    expect(options.skipLocalDays).toBeUndefined()
  })

  it('reads the slots before the plan, and the plan before the one batch', async () => {
    await ruleEdit()

    const order = [mockImportedSkipSlots, mockPlanSeriesGeneration, mockBatch].map(
      (mock) => mock.mock.invocationCallOrder[0]!,
    )
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(mockLinkedStartsAfter.mock.invocationCallOrder[0]!).toBeLessThan(
      mockPlanSeriesGeneration.mock.invocationCallOrder[0]!,
    )
  })

  it('never removes a linked event: the DELETE leaves it out, fixed series or not', async () => {
    await ruleEdit()
    expect(mockDeleteWhere).toHaveBeenLastCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, NO_CHECK_IN],
    })

    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])
    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, fixed: false })
    expect(mockDeleteWhere).toHaveBeenLastCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_LINKED, NO_CHECK_IN],
    })
  })

  it('sends nothing when the slots’ read fails, and logs it by name', async () => {
    mockImportedSkipSlots.mockRejectedValueOnce(
      Object.assign(new Error('Failed query: select ... params: person@example.com'), {
        name: 'DrizzleQueryError',
      }),
    )

    const result = await ruleEdit()

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    expect(mockBatch).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'DrizzleQueryError', ruleChanged: false },
      'Series rule edit failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('example.com')
  })

  it('sends nothing when the kept linked events’ read fails, and logs it by name', async () => {
    mockLinkedStartsAfter.mockRejectedValueOnce(
      Object.assign(new Error('Failed query: select ... params: person@example.com'), {
        name: 'DrizzleQueryError',
      }),
    )

    const result = await ruleEdit()

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(mockPlanSeriesGeneration).not.toHaveBeenCalled()
    expect(mockBatch).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'DrizzleQueryError', ruleChanged: false },
      'Series rule edit failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('example.com')
  })

  it('reads no slots for an edit that leaves the rule alone', async () => {
    await ruleEdit({ startMinutes: undefined, title: 'Renamed' })

    expect(mockImportedSkipSlots).not.toHaveBeenCalled()
    expect(mockLinkedStartsAfter).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })
})

// The DELETE of a fixed series' un-fixing edit keeps a linked event, stored
// fixed because the series was: the same batch frees it (#416, cybond-specs#9).
describe('updateSeriesFor: a rule change that un-fixes the series frees its kept occurrences', () => {
  /** The un-fix: this series' upcoming pending occurrences that are still fixed. */
  const STILL_FIXED_UPCOMING_OF_B = {
    op: 'and',
    args: [FUTURE_PENDING_OF_B, { op: 'eq', col: 'events.fixed', val: true }],
  }

  function unfixingRuleEdit(): Promise<unknown> {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])
    return updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, fixed: false })
  }

  it('sets fixed = false on the given user’s upcoming pending occurrences of the series', async () => {
    const result = await unfixingRuleEdit()

    expect(result).toHaveProperty('data')
    expect(mockUpdate).toHaveBeenCalledTimes(2)
    expect(mockUpdate).toHaveBeenNthCalledWith(1, eventSeries)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { fixed: false, updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, STILL_FIXED_UPCOMING_OF_B)
  })

  it('sends it in the one batch, after the DELETE and before the rebuilt rows', async () => {
    const rows = [{ seriesId: SERIES_ID, userId: USER_B, startAt: new Date('2026-03-03') }]
    mockPlanSeriesGeneration.mockResolvedValueOnce({ rows, generatedThrough: PLANNED_MARK })

    await unfixingRuleEdit()

    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(6)
    const order = [
      mockDeleteWhere.mock.invocationCallOrder[0]!,
      mockUpdateWhere.mock.invocationCallOrder[1]!,
      mockInsertValues.mock.invocationCallOrder[0]!,
      mockBatch.mock.invocationCallOrder[0]!,
    ]
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  // The mirror (#416): the DELETE of an edit that FIXES the series keeps a
  // linked event stored not fixed; the same statement, the other way, fixes it.
  it('a rule change that fixes the series sets fixed = true on its upcoming pending occurrences still free', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600, fixed: true })])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, fixed: true })

    expect(result).toHaveProperty('data')
    expect(mockUpdate).toHaveBeenCalledTimes(2)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { fixed: true, updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [FUTURE_PENDING_OF_B, { op: 'eq', col: 'events.fixed', val: false }],
    })
    // In the one batch, after the DELETE: series row, commit point, DELETE, the flag.
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(4)
    expect(mockDeleteWhere.mock.invocationCallOrder[0]!).toBeLessThan(
      mockUpdateWhere.mock.invocationCallOrder[1]!,
    )
  })

  it('writes no occurrence flag when the call sends the stored fixed value again', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, fixed: false })

    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('writes no occurrence flag when the series was not fixed', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith(eventSeries)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
  })
})

// An earlier end (#873): an upcoming row past it that the DELETE keeps only for
// its check-in (#771) would stand in the series past the series' own end, so
// it is detached instead (`seriesId` null): it stays, as a one-off, with its
// id, so its check-in still names it. A row with no check-in is deleted as on
// any rule edit, and one kept for another reason (fixed, linked) keeps its link.
describe('updateSeriesFor: an earlier end detaches the checked-in rows past it (#873)', () => {
  const NEW_END = new Date('2026-03-10T23:59:59.999Z')
  const PAST_NEW_END = { op: 'gt', col: 'events.startAt', val: NEW_END }

  function endEarlier(stored: Record<string, unknown> = {}, input = {}): Promise<unknown> {
    mockSelectLimit.mockResolvedValueOnce([
      seriesRow({ until: new Date('2026-06-30T23:59:59.999Z'), ...stored }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ until: NEW_END })])
    return updateSeriesFor(USER_B, { id: SERIES_ID, until: NEW_END.toISOString(), ...input })
  }

  it('clears the series link of the given user’s checked-in upcoming rows past the new end', async () => {
    const result = await endEarlier()

    expect(result).toHaveProperty('data')
    expect(mockUpdate).toHaveBeenCalledTimes(2)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      seriesId: null,
      updatedAt: expect.any(Date),
    })
    // The rows the DELETE would remove but for their check-in, and past the end.
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, HAS_CHECK_IN, PAST_NEW_END],
    })
  })

  it('still deletes the upcoming rows with no check-in, past the new end too, and never detaches one', async () => {
    await endEarlier()

    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, NO_CHECK_IN],
    })
    // The DELETE has no end bound: a row past the end with no check-in is in it.
    expect(mockDeleteWhere.mock.calls[0]![0].args).not.toContainEqual(PAST_NEW_END)
    expect(mockUpdateWhere.mock.calls[1]![0].args).not.toContainEqual(NO_CHECK_IN)
  })

  it('detaches in the one batch right after the DELETE, so a detached row takes none of the carries', async () => {
    const rows = [{ seriesId: SERIES_ID, userId: USER_B, startAt: new Date('2026-03-03') }]
    mockPlanSeriesGeneration.mockResolvedValueOnce({ rows, generatedThrough: PLANNED_MARK })

    await endEarlier({}, { remindMinutesBefore: 10 })

    expect(mockBatch).toHaveBeenCalledTimes(1)
    // Series row, commit point, sharing check, DELETE, the detach, the lead time's carry, INSERT.
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(7)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      seriesId: null,
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateSet).toHaveBeenLastCalledWith(
      expect.objectContaining({ remindMinutesBefore: 10, reminderSentAt: null }),
    )
    const order = [
      mockDeleteWhere.mock.invocationCallOrder[0]!,
      mockUpdateWhere.mock.invocationCallOrder[1]!,
      mockUpdateWhere.mock.invocationCallOrder[2]!,
      mockInsertValues.mock.invocationCallOrder[0]!,
      mockBatch.mock.invocationCallOrder[0]!,
    ]
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  // The `fixed` carry flips the upcoming free rows to fixed: a detach after it
  // would read `fixed = false` on rows already fixed and miss them.
  it('a series fixed in the same call detaches before the fixed carry, on the rows still free', async () => {
    await endEarlier({}, { fixed: true })

    expect(mockUpdate).toHaveBeenCalledTimes(3)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      seriesId: null,
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF, NOT_LINKED, HAS_CHECK_IN, PAST_NEW_END],
    })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(3, { fixed: true, updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(3, {
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_FIXED_ITSELF],
    })
    expect(mockDeleteWhere.mock.invocationCallOrder[0]!).toBeLessThan(
      mockUpdateWhere.mock.invocationCallOrder[1]!,
    )
    expect(mockUpdateWhere.mock.invocationCallOrder[1]!).toBeLessThan(
      mockUpdateWhere.mock.invocationCallOrder[2]!,
    )
  })

  // A row of a fixed series is fixed by the series alone (no row of it is read
  // as fixed on its own), and the person's save un-fixes the series: the
  // detached row leaves free, never a fixed one-off no one fixed.
  it('a fixed series un-fixed in the same call detaches its checked-in rows free', async () => {
    await endEarlier({ fixed: true }, { fixed: false })

    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      seriesId: null,
      fixed: false,
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [FUTURE_PENDING_OF_B, NOT_LINKED, HAS_CHECK_IN, PAST_NEW_END],
    })
  })

  it('detaches nothing from a series with no end', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ until: NEW_END })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])

    await updateSeriesFor(USER_B, { id: SERIES_ID, until: null })

    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith(eventSeries)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
  })
})

// The DELETE of a rule edit keeps linked events (#416) and occurrences fixed on
// their own (#285); they still carry the old lead time when the same save
// changes the reminder, so the batch carries the new one to them (#480).
describe('updateSeriesFor: a rule change that changes the reminder carries it to kept occurrences', () => {
  /** This series' upcoming pending occurrences whose lead time is not yet `minutes`. */
  function otherLeadTimeUpcomingOfB(minutes: number | null): unknown {
    return {
      op: 'and',
      args: [
        FUTURE_PENDING_OF_B,
        {
          op: 'sql',
          text: '? is distinct from ?',
          values: ['events.remindMinutesBefore', minutes],
        },
      ],
    }
  }

  function reminderRuleEdit(
    stored: number | null,
    sent: number | null,
    extra: Record<string, unknown> = {},
  ): Promise<unknown> {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: stored })])
    mockUpdateReturning.mockResolvedValueOnce([
      seriesRow({ startMinutes: 600, remindMinutesBefore: sent }),
    ])
    return updateSeriesFor(USER_B, {
      id: SERIES_ID,
      startMinutes: 600,
      remindMinutesBefore: sent,
      ...extra,
    })
  }

  it('sets the new lead time, re-armed, on the given user’s upcoming pending occurrences still on another', async () => {
    const result = await reminderRuleEdit(null, 10)

    expect(result).toHaveProperty('data')
    expect(mockUpdate).toHaveBeenCalledTimes(2)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      remindMinutesBefore: 10,
      reminderSentAt: null,
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, otherLeadTimeUpcomingOfB(10))
  })

  it('turning the reminder off compares against null, so a row on any lead time matches', async () => {
    await reminderRuleEdit(30, null)

    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      remindMinutesBefore: null,
      reminderSentAt: null,
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, otherLeadTimeUpcomingOfB(null))
  })

  it('sends it in the one batch, after the DELETE and before the rebuilt rows', async () => {
    const rows = [{ seriesId: SERIES_ID, userId: USER_B, startAt: new Date('2026-03-03') }]
    mockPlanSeriesGeneration.mockResolvedValueOnce({ rows, generatedThrough: PLANNED_MARK })

    await reminderRuleEdit(null, 10)

    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(6)
    const order = [
      mockDeleteWhere.mock.invocationCallOrder[0]!,
      mockUpdateWhere.mock.invocationCallOrder[1]!,
      mockInsertValues.mock.invocationCallOrder[0]!,
      mockBatch.mock.invocationCallOrder[0]!,
    ]
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('carries the reminder and the fixed flag in statements of their own when both change', async () => {
    await reminderRuleEdit(null, 10, { fixed: true })

    expect(mockBatch.mock.calls[0]![0]).toHaveLength(5)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { fixed: true, updatedAt: expect.any(Date) })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(3, {
      remindMinutesBefore: 10,
      reminderSentAt: null,
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(3, otherLeadTimeUpcomingOfB(10))
  })

  it('writes no occurrence reminder when the call sends the stored lead time again', async () => {
    await reminderRuleEdit(30, 30)

    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
  })

  it('writes no occurrence reminder when the call leaves the reminder out', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: 30 })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
  })
})

// A save that changes `fixed` or the reminder and no rule (#387): the series
// row and the carry to its upcoming occurrences go in ONE batch (one
// transaction), so a failure anywhere leaves both as they were: nothing is
// put back, because nothing was written.
// #798: a series is tracked by default, and a tracked change reaches every
// pending occurrence, past ones too, so today's earlier rows join (or leave)
// tonight's check-in. Completed rows keep the flag they had.
describe('updateSeriesFor: a tracked change carries to every pending occurrence (#798)', () => {
  /** Every pending occurrence of this series for this user, whatever its time. */
  const PENDING_OF_B = {
    op: 'and',
    args: [
      { op: 'eq', col: 'events.seriesId', val: SERIES_ID },
      { op: 'eq', col: 'events.userId', val: USER_B },
      { op: 'eq', col: 'events.status', val: 'pending' },
    ],
  }
  const STILL_ON = (flag: boolean): Record<string, unknown> => ({
    op: 'and',
    args: [PENDING_OF_B, { op: 'eq', col: 'events.tracked', val: flag }],
  })

  it('tracking a series sets tracked = true on its pending occurrences still untracked', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ tracked: false })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ tracked: true })])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, tracked: true })

    expect(result).toEqual({ data: seriesRow({ tracked: true }) })
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
    expect(mockUpdate).toHaveBeenNthCalledWith(1, eventSeries)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
    expect(mockUpdateSet.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ tracked: true, updatedAt: SERIES_STAMP }),
    )
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { tracked: true, updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, STANDING_OF_B)
    // No time bound: a pending row earlier today joins tonight's check-in.
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, STILL_ON(false))
  })

  it('untracking a series sets tracked = false on its pending occurrences still tracked', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ tracked: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ tracked: false })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, tracked: false })

    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      tracked: false,
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, STILL_ON(true))
  })

  it('writes the fixed carry and the tracked carry as statements of their own when both change', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: true, tracked: true })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, fixed: true, tracked: true })

    expect(mockBatch.mock.calls[0]![0]).toHaveLength(4)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { fixed: true, updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, FUTURE_PENDING_OF_B)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(3, { tracked: true, updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(3, STILL_ON(false))
  })

  it('writes no occurrence when the call sends the stored tracked value again', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ tracked: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ tracked: true })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, tracked: true, location: 'Gym' })

    expect(mockBatch).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('carries it in a rule change too: after the DELETE and before the rebuilt rows', async () => {
    const rows = [{ seriesId: SERIES_ID, userId: USER_B, startAt: new Date('2026-03-03') }]
    mockPlanSeriesGeneration.mockResolvedValueOnce({ rows, generatedThrough: PLANNED_MARK })
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ tracked: false })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600, tracked: true })])

    const result = await updateSeriesFor(USER_B, {
      id: SERIES_ID,
      startMinutes: 600,
      tracked: true,
    })

    expect(result).toHaveProperty('data')
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(6)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { tracked: true, updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, STILL_ON(false))
    // The rebuilt rows take the series' new value from the plan's row.
    expect(plannedSeries()).toMatchObject({ tracked: true })
    const order = [
      mockDeleteWhere.mock.invocationCallOrder[0]!,
      mockUpdateWhere.mock.invocationCallOrder[1]!,
      mockInsertValues.mock.invocationCallOrder[0]!,
    ]
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('a rule change that leaves tracked alone writes no tracked carry', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ tracked: true })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600, tracked: true })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, tracked: true })

    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })
})

describe('updateSeriesFor when a fixed or reminder save fails (#387)', () => {
  const failure = (text: string): Error =>
    Object.assign(new Error(`Failed query: update ... params: ${text}`), {
      name: 'DrizzleQueryError',
      params: [text],
    })

  function fixedSave(): Promise<unknown> {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: false })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: true })])
    return updateSeriesFor(USER_B, { id: SERIES_ID, fixed: true })
  }

  it('sends the series row and the carry as ONE batch, the row first, both stamped', async () => {
    const result = await fixedSave()

    expect(result).toEqual({ data: seriesRow({ fixed: true }) })
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
    expect(mockUpdate).toHaveBeenNthCalledWith(1, eventSeries)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
    expect(mockUpdateSet.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ fixed: true, updatedAt: SERIES_STAMP }),
    )
    expect(mockUpdateSet.mock.calls[1]![0]).toEqual({ fixed: true, updatedAt: expect.any(Date) })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, STANDING_OF_B)
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, FUTURE_PENDING_OF_B)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('answers a retry error when the batch fails, puts nothing back, logs only the class name', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mockBatch.mockRejectedValueOnce(failure('a secret value'))

    const result = await fixedSave()

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    // The batch's own two UPDATEs only: no third, reverting one.
    expect(mockUpdateSet).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'DrizzleQueryError', ruleChanged: false },
      'Series occurrences update failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
    expect(consoleError).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('logs a thrown non-error by an unknown name', async () => {
    mockBatch.mockRejectedValueOnce('a secret value')

    await fixedSave()

    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'unknown', ruleChanged: false },
      'Series occurrences update failed',
    )
  })

  it('answers Not found when the batch’s series write matched no row', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ remindMinutesBefore: null })])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, remindMinutesBefore: 30 })

    expect(result).toEqual({ error: 'Not found' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('updateSeriesFor: a save that changes no rule never writes back the rule it read (#922)', () => {
  /** Every rule column `ruleAsRead` compares: a save that changes no rule writes none but variants. */
  const RULE_COLUMNS = [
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
  /** The series row's write while it holds `seriesRow()`'s rule and text, as read (#851, #898). */
  const GUARDED_BY_RULE_AS_READ = {
    op: 'and',
    args: [
      SERIES_OWNED_BY_B,
      {
        op: 'and',
        args: [
          { op: 'eq', col: 'eventSeries.freq', val: 'weekly' },
          { op: 'eq', col: 'eventSeries.weekdays', val: [1, 3, 5] },
          isNull('eventSeries.dayOfMonth'),
          isNull('eventSeries.nthOrdinal'),
          isNull('eventSeries.nthWeekday'),
          isNull('eventSeries.month'),
          { op: 'eq', col: 'eventSeries.startMinutes', val: 540 },
          { op: 'eq', col: 'eventSeries.durationMin', val: 30 },
          isNull('eventSeries.timeZone'),
          isNull('eventSeries.until'),
          { op: 'eq', col: 'eventSeries.dayVariants', val: [] },
          { op: 'eq', col: 'eventSeries.slots', val: [] },
        ],
      },
      TEXT_AS_READ,
    ],
  }
  /** The same, for a write of the variants: the sharing as read too. */
  const GUARDED_BY_SHARING_AS_READ = {
    op: 'and',
    args: [
      ...GUARDED_BY_RULE_AS_READ.args,
      {
        op: 'and',
        args: [
          { op: 'eq', col: 'eventSeries.visibility', val: 'private' },
          { op: 'eq', col: 'eventSeries.locationVisible', val: false },
          { op: 'eq', col: 'eventSeries.descriptionVisible', val: false },
          { op: 'eq', col: 'eventSeries.details', val: [] },
        ],
      },
    ],
  }
  /** The commit point's select: the series row, dividing by zero unless this transaction wrote it. */
  const HELD = {
    held: {
      op: 'sql',
      text: '1 / (?)::int',
      values: [{ op: 'sql', text: '?.xmin = pg_current_xact_id()::xid', values: [eventSeries] }],
    },
  }

  /** The rule columns the series row's write sets. */
  function ruleColumnsWritten(): string[] {
    expect(mockUpdate).toHaveBeenNthCalledWith(1, eventSeries)
    const values = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    return RULE_COLUMNS.filter((column) => column in values)
  }

  it('a plain save writes its own fields and no rule column, with no commit point', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ color: '#2563eb' })])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, color: '#2563eb' })

    expect(result).toEqual({ data: seriesRow({ color: '#2563eb' }) })
    expect(ruleColumnsWritten()).toEqual([])
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ color: '#2563eb' }))
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, STANDING_OF_B)
    expect(mockSelect).toHaveBeenCalledTimes(1)
  })

  // #898: a column written back from the read would undo an edit made since.
  it.each([
    ['plain', { color: '#2563eb' }, { title: WEEKLY.title, description: null, details: [] }],
    ['carrying', { fixed: true }, { color: null, visibility: 'private', weeklyTarget: null }],
    ['rule', { startMinutes: 600 }, { title: WEEKLY.title, tracked: false, fixed: false }],
  ])('a %s save writes the fields it changes, none of those sent as read', async (...saved) => {
    const [, change, asRead] = saved
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow(change)])

    await updateSeriesFor(USER_B, { id: SERIES_ID, ...change, ...asRead })

    const written = Object.keys(mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>)
    const own = written.filter((column) => !RULE_COLUMNS.includes(column))
    const stamps = 'startMinutes' in change ? ['generatedThrough'] : Object.keys(change)
    expect(own).toEqual([...stamps, 'updatedAt'])
  })

  it.each([
    ['fixed', { fixed: true }],
    ['reminder', { remindMinutesBefore: 30 }],
    ['tracked', { tracked: true }],
  ])('a %s save carries with no rule column, behind the commit point', async (_save, change) => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow(change)])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, ...change })

    expect(result).toEqual({ data: seriesRow(change) })
    expect(ruleColumnsWritten()).toEqual([])
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, STANDING_OF_B)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
    expect(mockSelect).toHaveBeenLastCalledWith(HELD)
    expect(mockSelect).toHaveBeenCalledTimes(2)
  })

  it('a variant change is written only while the series holds the rule it read, its commit point next', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow()])
    const dayVariants = [{ weekday: 1, details: [] }]

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, dayVariants })

    expect(result).toEqual({ data: seriesRow() })
    expect(ruleColumnsWritten()).toEqual(['dayVariants'])
    expect(mockUpdateSet).toHaveBeenNthCalledWith(1, expect.objectContaining({ dayVariants }))
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, GUARDED_BY_SHARING_AS_READ)
    const [sent] = mockBatch.mock.calls[0]!
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBe(mockSelectWhere.mock.results[1]!.value)
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, SERIES_OWNED_BY_B)
    expect(mockSelectFrom).toHaveBeenNthCalledWith(2, eventSeries)
    expect(mockSelect).toHaveBeenNthCalledWith(2, HELD)
  })

  it('a title save fills rows only while the series holds the rule it read, its commit point next', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ title: 'Renamed' })])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Renamed' })

    expect(result).toEqual({ data: seriesRow({ title: 'Renamed' }) })
    expect(ruleColumnsWritten()).toEqual([])
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, GUARDED_BY_RULE_AS_READ)
    // The series row, its commit point, then the base fill (#888) between the
    // two statements that go with a new title.
    const [sent] = mockBatch.mock.calls[0]!
    expect(sent).toHaveLength(5)
    expect(sent[2]).toBe(TITLES_STOOD)
    expect(sent[4]).toBe(TITLES_TIGHTENED)
    expect(sent[1]).toBe(mockSelectWhere.mock.results[1]!.value)
    expect(mockSelect).toHaveBeenNthCalledWith(2, HELD)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, events)
  })

  it('answers a rule changed since the read as a changed series, logged as such', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockBatch.mockRejectedValueOnce(
      new DrizzleQueryError(
        'select 1',
        [],
        Object.assign(new Error('division by zero'), { name: 'NeonDbError', code: '22012' }),
      ),
    )

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Renamed' })

    expect(result).toEqual({ error: SERIES_CHANGED })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'NeonDbError', ruleChanged: true },
      'Series occurrences update failed',
    )
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('updateSeriesFor: sharing changes reach the series’ sessions', () => {
  const SHARED = {
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    details: [{ id: 'n1', kind: 'note', text: 'Bring a towel', shared: true }],
  }

  it.each([
    ['a stricter level', { visibility: 'busy' }],
    ['the location switched off', { locationVisible: false }],
    ['the description switched off', { descriptionVisible: false }],
    ['a block switched off', { details: [{ ...SHARED.details[0]!, shared: false }] }],
  ])(
    '%s alone goes in ONE batch with the series row, which is written first',
    async (_, change) => {
      const updated = seriesRow({ ...SHARED, ...change })
      mockSelectLimit.mockResolvedValueOnce([seriesRow(SHARED)])
      mockUpdateReturning.mockResolvedValueOnce([updated])

      const result = await updateSeriesFor(USER_B, { id: SERIES_ID, ...change })

      expect(result).toEqual({ data: updated })
      expect(mockBatch).toHaveBeenCalledTimes(1)
      expect(mockUpdate).toHaveBeenNthCalledWith(1, eventSeries)
      expect(mockUpdate).toHaveBeenCalledWith(events)
    },
  )

  it('a stricter level saved with a new time is written to the sessions in the rebuild’s batch', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow(SHARED)])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ ...SHARED, startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600, visibility: 'busy' })

    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenNthCalledWith(1, eventSeries)
    expect(mockUpdate).toHaveBeenCalledWith(events)
  })

  it('a save that only shares more writes the series row, then its upcoming sessions once', async () => {
    const change = { visibility: 'public', locationVisible: true, descriptionVisible: true }
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow(change)])

    const save = { id: SERIES_ID, ...change, upcomingSharing: 'share' }
    const result = await updateSeriesFor(USER_B, save)

    expect(result).toEqual({ data: seriesRow(change) })
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockUpdate.mock.calls).toEqual([[eventSeries], [events]])
  })

  it('writes the series row alone when the upcoming sessions are kept as they are', async () => {
    const change = { visibility: 'public', locationVisible: true, descriptionVisible: true }
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow(change)])

    expect(await updateSeriesFor(USER_B, { id: SERIES_ID, ...change })).toEqual({
      data: seriesRow(change),
    })
    expect(mockUpdate.mock.calls).toEqual([[eventSeries]])
  })
})

describe('updateSeriesFor when a rule change fails (#295)', () => {
  // The rule, the DELETE, the rebuilt rows and the mark go in one batch (one
  // transaction), so a failure anywhere leaves the series and its occurrences
  // as they were: nothing is put back, because nothing was written.
  const failure = Object.assign(new Error('Failed query: insert ... params: a secret value'), {
    name: 'DrizzleQueryError',
  })

  function ruleEdit(): Promise<unknown> {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])
    return updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })
  }

  it('answers a retry error when the batch fails, puts nothing back, logs by name', async () => {
    mockBatch.mockRejectedValueOnce(failure)

    const result = await ruleEdit()

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    // The batch's own series write only: no second, reverting UPDATE.
    expect(mockUpdateSet).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'DrizzleQueryError', ruleChanged: false },
      'Series rule edit failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  // #208: the failed batch wrote nothing, so the stored rule is still the old
  // one and saving the same rule again is a rule change again: it rebuilds.
  it('rebuilds on a re-save of the same rule after the batch failed', async () => {
    mockBatch.mockRejectedValueOnce(failure)
    expect(await ruleEdit()).toEqual({ error: expect.stringContaining('Save again to retry') })
    const [failed] = mockBatch.mock.calls[0]!

    const retried = await ruleEdit()

    expect(retried).toEqual({ data: seriesRow({ startMinutes: 600 }) })
    expect(mockPlanSeriesGeneration).toHaveBeenCalledTimes(2)
    expect(mockBatch).toHaveBeenCalledTimes(2)
    const [resent] = mockBatch.mock.calls[1]!
    expect(resent).toHaveLength(failed.length)
    expect(mockDelete).toHaveBeenCalledTimes(2)
    expect(mockUpdateSet.mock.calls[1]![0]).toEqual(
      expect.objectContaining({ startMinutes: 600, updatedAt: SERIES_STAMP }),
    )
  })

  it('sends nothing when working out the rebuilt rows fails', async () => {
    mockPlanSeriesGeneration.mockRejectedValueOnce(failure)

    const result = await ruleEdit()

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(mockBatch).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })
})

/**
 * Queues a "delete future" batch's two DELETE answers, in the order it sends
 * them: the upcoming occurrences' (none by default), then the series row's.
 */
function answerDeletes(
  seriesRows: readonly { id: string }[],
  upcoming: readonly { id: string }[] = [],
): void {
  mockDeleteReturning.mockResolvedValueOnce(upcoming).mockResolvedValueOnce(seriesRows)
}

describe('deleteSeriesFor', () => {
  it('deletes only the given user’s series and future pending occurrences', async () => {
    answerDeletes([{ id: SERIES_ID }])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(1, KEPT_OUT_FUTURE_PENDING_OF_B)
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(2, STANDING_OF_B)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  // #447: two separate DELETEs let a sweep insert between them, and the series
  // row's delete then unlinked its rows into one-offs.
  it('sends "delete future" as ONE batch: both locks, the two DELETEs, the calendars between them', async () => {
    answerDeletes([{ id: SERIES_ID }])

    await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })

    expect(mockBatch).toHaveBeenCalledTimes(1)
    const [queries] = mockBatch.mock.calls[0]!
    expect(queries).toHaveLength(5)
    // The person's lock first, then the series row's.
    expect(mockLockPerson).toHaveBeenCalledExactlyOnceWith(USER_B)
    expect(queries[0]).toBe(PERSON_LOCK)
    expect(queries[1]).toBe(SERIES_ROW_LOCK)
    expect(mockSelectFor).toHaveBeenCalledWith('update')
    // The lock is on the caller's own series row, whatever the options.
    expect(mockSelectWhere).toHaveBeenCalledWith(SERIES_OWNED_BY_B)
    // Then the occurrences' DELETE, answering the ids it took (#281).
    expect(mockDeleteReturning).toHaveBeenNthCalledWith(1, { id: 'events.id' })
    await expect(queries[2]).resolves.toEqual([])
    // The merged series' calendars while it still stands, on the DELETE's own condition.
    expect(queries[3]).toBe(LIST_AGAIN)
    expect(mockListAgain).toHaveBeenCalledExactlyOnceWith(USER_B, SERIES_ID, STANDING_OF_B)
    // Last, the series row's own DELETE, answering the id it took.
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(2, STANDING_OF_B)
    expect(mockDeleteReturning).toHaveBeenCalledTimes(2)
    expect(mockDeleteReturning).toHaveBeenNthCalledWith(2, { id: 'eventSeries.id' })
    await expect(queries[4]).resolves.toEqual([{ id: SERIES_ID }])
  })

  it('answers Not found when the batch’s series DELETE took no row', async () => {
    answerDeletes([])
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })

    expect(result).toEqual({ error: 'Not found' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  // cybond-specs#57: a merged-away series keeps its past events and its merge
  // record; its DELETE takes no row, and the row read after it says why.
  it.each<[string, WriteOptions]>([
    ['the app', {}],
    ['unlessFixed', { unlessFixed: true }],
  ])('refuses a series merged into another (%s) and says so', async (_who, options) => {
    answerDeletes([])
    mockSelectLimit.mockResolvedValueOnce([{ mergedIntoId: 'merged-series' }])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' }, options)

    expect(result).toEqual({ error: SERIES_MERGED })
    expect(mockSelectWhere).toHaveBeenLastCalledWith(SERIES_OWNED_BY_B)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('answers Not found when the app’s DELETE took no row of a series still standing', async () => {
    answerDeletes([])
    mockSelectLimit.mockResolvedValueOnce([{ mergedIntoId: null }])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })

    expect(result).toEqual({ error: 'Not found' })
  })

  it('"keep" sends the person’s lock and the series row’s DELETE, with no series lock', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: SERIES_ID }])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'keep' })

    expect(result).toEqual({ data: { success: true } })
    expect(mockLockPerson).toHaveBeenCalledExactlyOnceWith(USER_B)
    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toEqual([PERSON_LOCK, LIST_AGAIN, expect.anything()])
    expect(mockSelectFor).not.toHaveBeenCalled()
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
    expect(mockDeleteWhere).toHaveBeenCalledWith(STANDING_OF_B)
  })

  it('keeps an occurrence fixed on its own when future events go too (#285)', async () => {
    answerDeletes([{ id: SERIES_ID }])

    await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })

    // A row goes when it is not fixed itself, or when the series row is fixed:
    // then the person was told so by the delete dialog and every row is fixed.
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [
        FUTURE_PENDING_OF_B,
        { op: 'or', args: [NOT_FIXED_ITSELF, { op: 'exists', query: expect.anything() }] },
        NO_CHECK_IN,
      ],
    })
    // The subquery is the caller's own fixed series row; the other select is the batch's lock.
    expect(mockSelectWhere).toHaveBeenCalledTimes(2)
    expect(mockSelectWhere).toHaveBeenNthCalledWith(1, FIXED_SERIES_OF_B)
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, SERIES_OWNED_BY_B)
    // The series row's own DELETE is what it was.
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(2, STANDING_OF_B)
  })

  // #795, owner ruling: "Keep checked-in rows". Such a row stays, as one fixed
  // on its own does: the series row's delete leaves it a one-off.
  it('keeps an upcoming occurrence a check-in names when future events go (#795)', async () => {
    answerDeletes([{ id: SERIES_ID }])

    await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })

    const [occurrences] = mockDeleteWhere.mock.calls[0]! as [{ args: unknown[] }]
    expect(occurrences.args).toContainEqual(NO_CHECK_IN)
  })

  it('answers Not found when the user owns no such series', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'keep' })

    expect(result).toEqual({ error: 'Not found' })
  })
})

// #494: an import sync locks event rows, then needs a KEY SHARE on their series
// row; a delete holds that row and then needs the event rows. Postgres breaks
// the deadlock by aborting one of them, and the delete's write may be the one.
describe('deleteSeriesFor when its write fails (#494)', () => {
  const failure = Object.assign(new Error('Failed query: delete ... params: a secret value'), {
    name: 'DrizzleQueryError',
  })

  const failBatch = (): unknown => mockBatch.mockRejectedValueOnce(failure)
  const failDelete = (): unknown => mockDeleteReturning.mockRejectedValueOnce(failure)

  it.each<[string, string, () => unknown, WriteOptions]>([
    ['deleteFuture', 'the app', failBatch, {}],
    ['deleteFuture', 'unlessFixed', failBatch, { unlessFixed: true }],
    ['keep', 'the app', failDelete, {}],
    ['keep', 'unlessFixed', failDelete, { unlessFixed: true }],
  ])(
    '%s (%s) answers a retry error, logs by name, reads nothing more',
    async (mode, _who, fail, options) => {
      fail()

      const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode }, options)

      expect(result).toEqual({ error: SERIES_DELETE_FAILED })
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledWith(
        { userId: USER_B, seriesId: SERIES_ID, errorName: 'DrizzleQueryError' },
        'Series delete failed',
      )
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
      // Nothing was deleted, so no page changed, and no read tells a refusal apart.
      expect(revalidatePath).not.toHaveBeenCalled()
      expect(mockSelectLimit).not.toHaveBeenCalled()
    },
  )
})

// cybond-specs#46: with events added to it a series goes in a batch of its own
// (src/server/core/series-added-delete.ts), and the answer says what became of them.
describe('deleteSeriesFor for a series with events added to it', () => {
  beforeEach(() => {
    mockAddedAtDelete.mockResolvedValue({ count: 3, deletable: 2, kept: ['Race'] })
  })

  it('keeps them unless told otherwise, and says how many', async () => {
    mockDeleteWithAdded.mockResolvedValue({
      upcomingRemoved: [],
      addedRemoved: 0,
      removed: [{ id: SERIES_ID }],
    })

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'keep' })

    expect(result).toEqual({ data: { success: true, added: { kept: 3, deleted: 0 } } })
    expect(mockAddedAtDelete).toHaveBeenCalledExactlyOnceWith(USER_B, SERIES_ID, expect.any(Date))
    expect(mockDeleteWithAdded).toHaveBeenCalledExactlyOnceWith(
      USER_B,
      SERIES_ID,
      expect.any(Date),
      { series: STANDING_OF_B, occurrences: null, added: 'keep' },
    )
    expect(mockBatch).not.toHaveBeenCalled()
  })

  it('deletes them too when told to, beside the upcoming occurrences', async () => {
    mockDeleteWithAdded.mockResolvedValue({
      upcomingRemoved: [{ id: 'occurrence' }],
      addedRemoved: 2,
      removed: [{ id: SERIES_ID }],
    })

    const result = await deleteSeriesFor(USER_B, {
      id: SERIES_ID,
      mode: 'deleteFuture',
      added: 'delete',
    })

    expect(result).toEqual({ data: { success: true, added: { kept: 1, deleted: 2 } } })
    expect(mockDeleteWithAdded.mock.calls[0]![3]).toEqual({
      series: STANDING_OF_B,
      occurrences: KEPT_OUT_FUTURE_PENDING_OF_B,
      added: 'delete',
    })
  })
})

describe('updateSeriesFor with unlessFixed', () => {
  const RENAME = { id: SERIES_ID, title: 'Daily sync' }

  it('refuses any change of a fixed series, a rename too', async () => {
    mockSelectLimit.mockResolvedValue([seriesRow({ fixed: true })])
    expect(
      await updateSeriesFor(USER_B, RENAME, LIST_MERGE_RETRIES, { unlessFixed: true }),
    ).toEqual({ error: SERIES_FIXED })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(await updateSeriesFor(USER_B, RENAME)).not.toEqual({ error: SERIES_FIXED })
  })

  it.each([
    ['a rename', { title: 'Daily sync' }],
    ['turning the habit on', { tracked: true }],
    ['a colour', { color: '#2563eb' }],
  ])('holds the write of %s to the series still being unfixed', async (_name, change) => {
    mockSelectLimit.mockResolvedValue([seriesRow({ fixed: false })])
    await updateSeriesFor(USER_B, { id: SERIES_ID, ...change }, LIST_MERGE_RETRIES, {
      unlessFixed: true,
    })
    const { args } = mockUpdateWhere.mock.calls[0]![0] as { args: unknown[] }
    expect(args).toContainEqual({ op: 'eq', col: 'eventSeries.fixed', val: false })
  })
})

describe('deleteSeriesFor with unlessFixed', () => {
  // A subquery is what the mocked `where` answers: tag each one with its predicate.
  function tagSubqueries(): void {
    mockSelectWhere.mockImplementation((predicate: unknown) => ({
      subquery: predicate,
      limit: mockSelectLimit,
      for: mockSelectFor,
    }))
  }
  const NO_FIXED_SERIES_ROW = {
    op: 'notExists',
    query: expect.objectContaining({
      subquery: {
        op: 'and',
        args: [SERIES_OWNED_BY_B, { op: 'eq', col: 'eventSeries.fixed', val: true }],
      },
    }),
  }
  // Any fixed occurrence of the series, whatever its status or time: a fixed
  // upcoming one that a check-in completed still stops the delete.
  const NO_FIXED_OCCURRENCE = {
    op: 'notExists',
    query: expect.objectContaining({
      subquery: {
        op: 'and',
        args: [
          { op: 'eq', col: 'events.seriesId', val: SERIES_ID },
          { op: 'eq', col: 'events.userId', val: USER_B },
          { op: 'eq', col: 'events.fixed', val: true },
        ],
      },
    }),
  }

  it('makes both DELETEs conditional on no row of the series being fixed', async () => {
    tagSubqueries()
    answerDeletes([{ id: SERIES_ID }])

    const result = await deleteSeriesFor(
      USER_B,
      { id: SERIES_ID, mode: 'deleteFuture' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [
        FUTURE_PENDING_OF_B,
        { op: 'eq', col: 'events.fixed', val: false },
        // #795: a checked-in upcoming row stays, a one-off once the series goes.
        NO_CHECK_IN,
        NO_FIXED_SERIES_ROW,
        NO_FIXED_OCCURRENCE,
      ],
    })
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        STANDING_OF_B,
        { op: 'eq', col: 'eventSeries.fixed', val: false },
        NO_FIXED_OCCURRENCE,
      ],
    })
    // The conditions are subqueries of the DELETEs: no statement of their own is awaited.
    expect(mockSelectLimit).not.toHaveBeenCalled()
  })

  it('reports the refusal when the series row is still there: something was fixed', async () => {
    tagSubqueries()
    answerDeletes([])
    mockSelectLimit.mockResolvedValueOnce([{ mergedIntoId: null }])

    const result = await deleteSeriesFor(
      USER_B,
      { id: SERIES_ID, mode: 'deleteFuture' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: SERIES_FIXED })
    expect(mockSelectWhere).toHaveBeenLastCalledWith(SERIES_OWNED_BY_B)
  })

  // #281: an occurrence fixed after the occurrences' DELETE ran and before the
  // series row's stops only the second DELETE. The upcoming rows are gone, so
  // the answer says that part of the delete happened, not the plain refusal.
  it('says the upcoming events went when only the series row’s DELETE was refused', async () => {
    tagSubqueries()
    answerDeletes([], [{ id: 'upcoming-1' }, { id: 'upcoming-2' }])
    mockSelectLimit.mockResolvedValueOnce([{ mergedIntoId: null }])

    const result = await deleteSeriesFor(
      USER_B,
      { id: SERIES_ID, mode: 'deleteFuture' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: SERIES_PARTLY_DELETED })
    // The occurrences' DELETE answers the ids it took, as the series row's does.
    expect(mockDeleteReturning).toHaveBeenNthCalledWith(1, { id: 'events.id' })
    expect(mockDeleteReturning).toHaveBeenNthCalledWith(2, { id: 'eventSeries.id' })
    // Rows changed, so the pages that show them are revalidated.
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, mode: 'deleteFuture' },
      'Series partly deleted',
    )
  })

  // The caller's own event linked to a series they do not own: the lock takes
  // no row, so taking that event is not a partial delete of the caller's series.
  it('answers Not found, not a partial delete, for a series the caller does not own', async () => {
    tagSubqueries()
    mockSelectFor.mockReturnValueOnce([])
    answerDeletes([], [{ id: 'own-event-in-their-series' }])
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await deleteSeriesFor(
      USER_B,
      { id: SERIES_ID, mode: 'deleteFuture' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: 'Not found' })
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'Series partly deleted')
  })

  it('answers Not found when the user owns no such series', async () => {
    tagSubqueries()
    answerDeletes([])
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await deleteSeriesFor(
      USER_B,
      { id: SERIES_ID, mode: 'deleteFuture' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: 'Not found' })
  })

  it('keeps the condition on the series row when the occurrences stay', async () => {
    tagSubqueries()
    mockDeleteReturning.mockResolvedValueOnce([{ id: SERIES_ID }])

    await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'keep' }, { unlessFixed: true })

    expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        STANDING_OF_B,
        { op: 'eq', col: 'eventSeries.fixed', val: false },
        NO_FIXED_OCCURRENCE,
      ],
    })
  })

  it('without it, the series row’s DELETE has no fixed condition: the app’s delete', async () => {
    answerDeletes([{ id: SERIES_ID }])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' }, {})

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(1, KEPT_OUT_FUTURE_PENDING_OF_B)
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(2, STANDING_OF_B)
    // The one select is the occurrences' EXISTS subquery; no statement reads a row.
    expect(mockSelectLimit).not.toHaveBeenCalled()
  })
})

describe('countKeptOnEditFor', () => {
  it('counts for several series at once, by the rule of one, a fixed series aside', async () => {
    const groupBy = vi.fn().mockResolvedValue([{ seriesId: SERIES_ID, count: 2 }])
    mockSelectWhere.mockReturnValueOnce({ groupBy })

    const counts = await countKeptOnEditFor(USER_B, [SERIES_ID])

    expect(counts).toEqual(new Map([[SERIES_ID, 2]]))
    const [where] = mockSelectWhere.mock.calls[0] as [{ args: unknown[] }]
    expect(where.args[1]).toEqual({
      op: 'or',
      args: [{ op: 'eq', col: 'events.fixed', val: true }, LINKED, HAS_CHECK_IN],
    })
  })

  it('reads nothing for no series', async () => {
    expect(await countKeptOnEditFor(USER_B, [])).toEqual(new Map())
    expect(mockSelect).not.toHaveBeenCalled()
  })
})

describe('countKeptFixedOccurrencesFor', () => {
  it('counts the upcoming occurrences a rule edit keeps: fixed on their own, linked or checked in', async () => {
    mockSelectWhere.mockReturnValueOnce({}).mockResolvedValueOnce([{ count: 2 }])

    const result = await countKeptFixedOccurrencesFor(USER_B, { id: SERIES_ID, kind: 'edit' })

    expect(result).toEqual({ data: { count: 2 } })
    // One WHERE, so a row both fixed and linked is one row: upcoming, and
    // either fixed itself (series row not fixed) or pointed at by a link (the
    // rows `notLinked()` keeps out of the edit's DELETE, a fixed series' too)
    // or named by a check-in (the rows `noCheckIn()` keeps out of it, #771).
    expect(mockSelectWhere).toHaveBeenNthCalledWith(1, FIXED_SERIES_OF_B)
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        FUTURE_PENDING_OF_B,
        {
          op: 'or',
          args: [
            {
              op: 'and',
              args: [
                { op: 'eq', col: 'events.fixed', val: true },
                { op: 'notExists', query: expect.anything() },
              ],
            },
            LINKED,
            HAS_CHECK_IN,
          ],
        },
      ],
    })
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('counts what deleteFuture spares in the delete kind: fixed on their own or checked in, not linked', async () => {
    mockSelectWhere.mockReturnValueOnce({}).mockResolvedValueOnce([{ count: 1 }])

    const result = await countKeptFixedOccurrencesFor(USER_B, { id: SERIES_ID, kind: 'delete' })

    expect(result).toEqual({ data: { count: 1 } })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        FUTURE_PENDING_OF_B,
        {
          op: 'or',
          args: [
            {
              op: 'and',
              args: [
                { op: 'eq', col: 'events.fixed', val: true },
                { op: 'notExists', query: expect.anything() },
              ],
            },
            HAS_CHECK_IN,
          ],
        },
      ],
    })
  })

  it('answers zero when no row comes back', async () => {
    mockSelectWhere.mockReturnValueOnce({}).mockResolvedValueOnce([])

    expect(await countKeptFixedOccurrencesFor(USER_B, { id: SERIES_ID, kind: 'edit' })).toEqual({
      data: { count: 0 },
    })
  })

  it('refuses an id that is not a uuid, and any extra key, before any query', async () => {
    for (const input of [
      { id: 'nope', kind: 'edit' },
      { id: SERIES_ID },
      { id: SERIES_ID, kind: 'edit', userId: 'user-a' },
      null,
    ]) {
      const result = await countKeptFixedOccurrencesFor(USER_B, input)
      expect(result).toHaveProperty('error')
    }
    expect(mockSelect).not.toHaveBeenCalled()
  })
})

// #291 case 4. drizzle's `and` answers `undefined` for an empty list and drops
// an `undefined` member, and `.where(undefined)` is a statement with no WHERE:
// every row of the table. These cases take a condition away and expect the
// write not to run at all.
describe('a series write never runs without its whole condition (#291)', () => {
  const realAnd = vi.mocked(and).getMockImplementation()!

  /** `and` loses the upcoming-occurrences condition (the one with the time bound). */
  function loseUpcomingCondition(): void {
    vi.mocked(and).mockImplementation((...args: unknown[]) =>
      args.some((arg) => (arg as { op?: string } | undefined)?.op === 'gt')
        ? undefined
        : realAnd(...(args as Parameters<typeof and>)),
    )
  }

  afterEach(() => {
    vi.mocked(and).mockImplementation(realAnd)
  })

  it('deleteSeriesFor: no DELETE when the series-row condition is missing', async () => {
    vi.mocked(and).mockReturnValue(undefined)

    await expect(deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'keep' })).rejects.toThrow(
      'A series write needs its whole condition',
    )
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('deleteSeriesFor: no DELETE when the occurrences’ fixed condition is missing', async () => {
    // Dropped silently, it would leave "every upcoming pending occurrence", fixed ones too.
    vi.mocked(or).mockReturnValueOnce(undefined)

    await expect(deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })).rejects.toThrow(
      'A series write needs its whole condition',
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockBatch).not.toHaveBeenCalled()
  })

  it('updateSeriesFor: a rule change sends nothing at all and asks for a retry', async () => {
    loseUpcomingCondition()
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(mockBatch).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('updateSeriesFor: a fixed change sends nothing at all and asks for a retry (#387)', async () => {
    loseUpcomingCondition()
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, fixed: true })

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    // The series row and its carry are one batch: neither is built, so neither is sent.
    expect(mockBatch).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

// #665: drizzle wraps a failed statement in DrizzleQueryError; the log names the
// driver error under it, which is what tells a deadlock from a timeout.
describe('series write failures log the driver error name (#665)', () => {
  const wrapped = (): DrizzleQueryError =>
    new DrizzleQueryError('select 1', [], new RangeError('driver failure'))
  const loggedWith = (message: string): unknown =>
    vi.mocked(logger.error).mock.calls.find(([, msg]) => msg === message)?.[0]

  it('create', async () => {
    mockPlanSeriesGeneration.mockRejectedValueOnce(wrapped())
    await createSeriesFor(USER_B, WEEKLY)
    expect(loggedWith('Series create failed')).toMatchObject({ errorName: 'RangeError' })
  })

  it('rule edit', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])
    mockBatch.mockRejectedValueOnce(wrapped())
    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })
    expect(loggedWith('Series rule edit failed')).toMatchObject({ errorName: 'RangeError' })
  })

  it('occurrences update', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: false })])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ fixed: true })])
    mockBatch.mockRejectedValueOnce(wrapped())
    await updateSeriesFor(USER_B, { id: SERIES_ID, fixed: true })
    expect(loggedWith('Series occurrences update failed')).toMatchObject({
      errorName: 'RangeError',
    })
  })

  it('delete', async () => {
    mockBatch.mockRejectedValueOnce(wrapped())
    await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })
    expect(loggedWith('Series delete failed')).toMatchObject({ errorName: 'RangeError' })
  })
})
