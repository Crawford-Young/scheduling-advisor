import { describe, it, expect, vi, beforeEach } from 'vitest'

// The userId-parameter "All in series" core (cybond-specs#37): identity is the
// caller's argument, never a session read, and every statement is scoped to
// it. The full behaviour is pinned through the action wrapper in
// src/server/actions/event-bulk.series.test.ts; these cases pin the core's
// own contract.

const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSelectFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
// The series row's UPDATE and the occurrences' go in one db.batch (#446): its
// statements are the builders above, so it answers their results in order.
// The one select in a batch is its commit point (`ruleWriteHeld`): it answers
// a row, as Postgres does while the series stands.
const mockBatch = vi.hoisted(() =>
  vi.fn((queries: readonly (PromiseLike<unknown> | { readonly limit?: unknown })[]) =>
    Promise.all(queries.map((query) => (query && 'limit' in query ? [{ held: 1 }] : query))),
  ),
)

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect, update: mockUpdate, batch: mockBatch } }))
vi.mock('@/server/google-import/links', () => ({ isImportedSeries: vi.fn(async () => false) }))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    seriesSlot: 'events.seriesSlot',
    status: 'events.status',
    startAt: 'events.startAt',
    fixed: 'events.fixed',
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
    slots: 'eventSeries.slots',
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
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  ne: vi.fn((col: unknown, val: unknown) => ({ op: 'ne', col, val })),
  not: vi.fn((condition: unknown) => ({ op: 'not', condition })),
  sql: vi.fn(() => ({ op: 'sql' })),
  exists: vi.fn((query: unknown) => ({ op: 'exists', query })),
  notExists: vi.fn((query: unknown) => ({ op: 'notExists', query })),
}))

import { events, eventSeries } from '@/db/schema'
import { sql } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { logger } from '@/lib/logger'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { DETAILS_FULL, NOT_FOUND, SERIES_MERGED } from '@/lib/refusals'
import { TIME_CHANGED_ELSEWHERE } from '@/lib/time-changed'
import { revalidatePath } from 'next/cache'
import {
  FIXED_EVENT_ERROR,
  SERIES_EDIT_FAILED,
  updateSeriesOccurrencesFor,
} from '@/server/core/series-edit'

const USER_B = 'user-b'
const EVENT_ID = '550e8400-e29b-41d4-a716-446655440000'
const SERIES_ID = '660e8400-e29b-41d4-a716-446655440001'

beforeEach(() => {
  vi.resetAllMocks()
  // A locked read stands as the subquery the edited row's commit point reads from.
  mockSelectWhere.mockReturnValue({
    limit: mockSelectLimit,
    for: () => ({ as: () => ({ details: 'locked.details' }) }),
  })
  mockSelectFrom.mockReturnValue({ where: mockSelectWhere })
  mockSelect.mockReturnValue({ from: mockSelectFrom })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
  mockUpdateWhere.mockImplementation(() =>
    Object.assign(Promise.resolve(undefined), { returning: mockUpdateReturning }),
  )
})

/** What each `.returning()` built so far answered, in the order the statements were built. */
function mockReturningResults(): unknown[] {
  return mockUpdateReturning.mock.results.map((result) => result.value)
}

describe('updateSeriesOccurrencesFor', () => {
  it('reads the edited event and its series, and writes, only for the given user', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([
        {
          seriesId: SERIES_ID,
          startAt: new Date('2026-01-05T14:00:00.000Z'),
          endAt: new Date('2026-01-05T15:00:00.000Z'),
          allDay: false,
          fixed: false,
        },
      ])
      .mockResolvedValueOnce([{ freq: 'weekly', timeZone: 'UTC', dayVariants: [], slots: [] }])
    mockUpdateReturning
      .mockResolvedValueOnce([{ id: EVENT_ID }, { id: 'later' }])
      .mockResolvedValueOnce([{ id: SERIES_ID }])

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { title: 'Renamed' },
    })

    expect(result).toEqual({ data: { count: 2 } })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [
        { op: 'eq', col: 'events.id', val: EVENT_ID },
        { op: 'eq', col: 'events.userId', val: USER_B },
      ],
    })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        { op: 'eq', col: 'eventSeries.id', val: SERIES_ID },
        { op: 'eq', col: 'eventSeries.userId', val: USER_B },
      ],
    })
    const eventsWhere = mockUpdateWhere.mock.calls[0]?.[0] as { args: unknown[] }
    expect(eventsWhere.args[0]).toEqual({ op: 'eq', col: 'events.userId', val: USER_B })
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('scopes every read and write of a details edit to the given user', async () => {
    const details = [{ id: 'n', kind: 'note', text: 'Bring water', shared: false }]
    mockSelectLimit
      .mockResolvedValueOnce([
        {
          seriesId: SERIES_ID,
          startAt: new Date('2026-01-05T14:00:00.000Z'),
          endAt: new Date('2026-01-05T15:00:00.000Z'),
          allDay: false,
          fixed: false,
          details,
        },
      ])
      .mockResolvedValueOnce([
        { freq: 'weekly', timeZone: 'UTC', dayVariants: [], slots: [], details },
      ])
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])

    await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { details: [{ ...details[0], text: 'Bring a towel' }] },
    })

    const wheres = [...mockSelectWhere.mock.calls, ...mockUpdateWhere.mock.calls].map(([w]) =>
      JSON.stringify(w),
    )
    expect(mockUpdateWhere).toHaveBeenCalledTimes(2)
    for (const where of wheres) {
      expect(where).toMatch(/"col":"(events|eventSeries)\.userId","val":"user-b"/)
    }
  })

  it('answers Not found for an event the user does not own, and writes nothing', async () => {
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { title: 'Mine now' },
    })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // cybond-specs#57: every change goes to the series it was merged into.
  it('refuses an event of a series merged into another, and writes nothing', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([
        {
          seriesId: SERIES_ID,
          startAt: new Date('2026-01-05T14:00:00.000Z'),
          endAt: new Date('2026-01-05T15:00:00.000Z'),
          allDay: false,
          fixed: false,
        },
      ])
      .mockResolvedValueOnce([
        {
          freq: 'weekly',
          timeZone: 'UTC',
          dayVariants: [],
          slots: [],
          mergedIntoId: 'merged-series',
        },
      ])

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { title: 'Renamed' },
    })

    expect(result).toEqual({ error: SERIES_MERGED })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockBatch).not.toHaveBeenCalled()
  })

  it('validates the input itself: a malformed payload reads nothing', async () => {
    const result = await updateSeriesOccurrencesFor(USER_B, { eventId: 'nope' })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('refuses a title past the cap and reads nothing (#423)', async () => {
    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { title: 'a'.repeat(MAX_TITLE_LENGTH + 1) },
    })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })
})

// The races themselves run on Postgres, in tests/integration/series-merge-race.pg.test.ts.
describe('updateSeriesOccurrencesFor and the series the page showed (cybond-specs#57)', () => {
  const SHOWN = '770e8400-e29b-41d4-a716-446655440002'
  const EDITED = {
    seriesId: SERIES_ID,
    startAt: new Date('2026-01-05T14:00:00.000Z'),
    endAt: new Date('2026-01-05T15:00:00.000Z'),
    allDay: false,
    fixed: false,
  }
  const SERIES = { freq: 'weekly', timeZone: 'UTC', dayVariants: [], slots: [] }
  const RENAME = { eventId: EVENT_ID, fields: { title: 'Renamed' } }
  /** The time as it stands: nothing of the series changes, so the occurrences go alone. */
  const SAME_TIME = {
    eventId: EVENT_ID,
    startAt: EDITED.startAt.toISOString(),
    endAt: EDITED.endAt.toISOString(),
  }

  it('asks to save again when that series is gone, looked up for the given user alone', async () => {
    mockSelectLimit.mockResolvedValueOnce([EDITED]).mockResolvedValueOnce([])

    expect(await updateSeriesOccurrencesFor(USER_B, RENAME, { shownSeriesId: SHOWN })).toEqual({
      error: SERIES_EDIT_FAILED,
    })
    expect(mockSelectWhere).toHaveBeenLastCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'eventSeries.id', val: SHOWN },
        { op: 'eq', col: 'eventSeries.userId', val: USER_B },
      ],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    ['the series the event is in', SERIES_ID, []],
    ['another that still stands', SHOWN, [[{ id: SHOWN }]]],
  ])('saves as before when it is %s', async (_which, shownSeriesId, lookedUp) => {
    mockSelectLimit.mockResolvedValueOnce([EDITED])
    for (const rows of lookedUp) mockSelectLimit.mockResolvedValueOnce(rows)
    mockSelectLimit.mockResolvedValueOnce([SERIES])
    mockUpdateReturning
      .mockResolvedValueOnce([{ id: EVENT_ID }])
      .mockResolvedValueOnce([{ id: SERIES_ID }])

    expect(await updateSeriesOccurrencesFor(USER_B, RENAME, { shownSeriesId })).toEqual({
      data: { count: 1 },
    })
  })

  it.each([
    ['is in another series now', [{ id: EVENT_ID }], SERIES_EDIT_FAILED],
    ['is gone too', [], NOT_FOUND],
  ])('a series gone between the reads, the event %s', async (_what, moved, error) => {
    mockSelectLimit
      .mockResolvedValueOnce([EDITED])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(moved)

    expect(await updateSeriesOccurrencesFor(USER_B, RENAME, { shownSeriesId: SERIES_ID })).toEqual({
      error,
    })
    expect(mockSelectWhere).toHaveBeenLastCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.id', val: EVENT_ID },
        { op: 'eq', col: 'events.userId', val: USER_B },
        { op: 'ne', col: 'events.seriesId', val: SERIES_ID },
      ],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['naming the series', { shownSeriesId: SERIES_ID }, [{ id: EVENT_ID }], SERIES_EDIT_FAILED],
    ['naming none', {}, undefined, NOT_FOUND],
  ])('a save %s that wrote no row never answers a count', async (_how, options, moved, error) => {
    mockSelectLimit.mockResolvedValueOnce([EDITED]).mockResolvedValueOnce([SERIES])
    if (moved !== undefined) mockSelectLimit.mockResolvedValueOnce(moved)
    mockUpdateReturning.mockResolvedValueOnce([])

    expect(await updateSeriesOccurrencesFor(USER_B, SAME_TIME, options)).toEqual({ error })
    expect(mockBatch).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('updateSeriesOccurrencesFor over a list changed since the form opened', () => {
  const note = (id: string): Record<string, unknown> => ({
    id,
    kind: 'note',
    text: 'kept',
    shared: false,
  })
  const theirs = Array.from({ length: 20 }, (_, at) => note(`t${at}`))
  const base = { opened: [], edited: [] }

  it('writes the block this form changed over the list stored now', async () => {
    const block = (id: string, text: string): Record<string, unknown> => ({
      id,
      kind: 'note',
      text,
      shared: false,
    })
    const stored = [block('a', 'changed since'), block('b', 'as opened')]
    mockSelectLimit
      .mockResolvedValueOnce([
        { seriesId: SERIES_ID, startAt: null, endAt: null, fixed: false, details: stored },
      ])
      .mockResolvedValueOnce([
        { freq: 'weekly', timeZone: 'UTC', dayVariants: [], slots: [], details: stored },
      ])
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])

    await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: {
        details: [block('a', 'as opened'), block('b', 'typed here')],
        detailsBase: { opened: ['a', 'b'], edited: ['b'] },
      },
    })

    // The list is bound into the statements' SQL.
    const bound = vi.mocked(sql).mock.calls.flatMap((call) => call.slice(1))
    expect(bound).toContain(JSON.stringify([block('a', 'changed since'), block('b', 'typed here')]))
  })

  it('keeps a block only the series has on its row', async () => {
    const block = (id: string, on: boolean): Record<string, unknown> => ({
      id,
      kind: 'note',
      text: 'kept',
      shared: on,
    })
    mockSelectLimit
      .mockResolvedValueOnce([
        { seriesId: SERIES_ID, startAt: null, endAt: null, fixed: false, details: [] },
      ])
      .mockResolvedValueOnce([
        {
          freq: 'weekly',
          timeZone: 'UTC',
          visibility: 'friends',
          dayVariants: [],
          slots: [],
          details: [block('later', true)],
        },
      ])
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])

    await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { details: [block('mine', false)], detailsBase: base },
    })

    const bound = vi.mocked(sql).mock.calls.flatMap((call) => call.slice(1))
    expect(bound).toContain(JSON.stringify([block('mine', false), block('later', true)]))
  })

  it('writes nothing when the two no longer fit', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([
        { seriesId: SERIES_ID, startAt: null, endAt: null, fixed: false, details: theirs },
      ])
      .mockResolvedValueOnce([{ freq: 'weekly', timeZone: 'UTC', dayVariants: [], slots: [] }])

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { details: [note('mine')], detailsBase: base },
    })

    expect(result).toEqual({ error: DETAILS_FULL })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('updateSeriesOccurrencesFor when a list moves before its write', () => {
  const block = { id: 'a', kind: 'note', text: 'typed here', shared: false }
  const save = {
    eventId: EVENT_ID,
    fields: { details: [block], detailsBase: { opened: ['a'], edited: ['a'] } },
  }
  const commitPoint = new DrizzleQueryError(
    'select 1',
    [],
    Object.assign(new Error('division by zero'), { name: 'NeonDbError', code: '22012' }),
  )
  /** One try's two reads: the edited row, then its series. */
  const reads = (): void => {
    mockSelectLimit
      .mockResolvedValueOnce([
        { seriesId: SERIES_ID, startAt: null, endAt: null, fixed: false, details: [] },
      ])
      .mockResolvedValueOnce([
        { freq: 'weekly', timeZone: 'UTC', dayVariants: [], slots: [], details: [] },
      ])
  }
  /** The read that finds a list moved, the rule and sharing as they were. */
  const listMoved = (): void => {
    mockSelectLimit.mockResolvedValueOnce([{ id: SERIES_ID }])
  }

  beforeEach(() => {
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])
  })

  it('merges again over the new lists and writes', async () => {
    reads()
    listMoved()
    reads()
    mockBatch.mockRejectedValueOnce(commitPoint)

    expect(await updateSeriesOccurrencesFor(USER_B, save)).toEqual({ data: { count: 1 } })
    expect(mockBatch).toHaveBeenCalledTimes(2)
  })

  it('gives the refusal after the last try', async () => {
    reads()
    listMoved()
    reads()
    listMoved()
    reads()
    mockBatch.mockRejectedValue(commitPoint)

    expect(await updateSeriesOccurrencesFor(USER_B, save)).toEqual({ error: SERIES_EDIT_FAILED })
    expect(mockBatch).toHaveBeenCalledTimes(3)
  })

  it('does not try again when something else refused the write', async () => {
    reads()
    mockSelectLimit.mockResolvedValueOnce([])
    mockBatch.mockRejectedValueOnce(commitPoint)

    expect(await updateSeriesOccurrencesFor(USER_B, save)).toEqual({ error: SERIES_EDIT_FAILED })
    expect(mockBatch).toHaveBeenCalledTimes(1)
  })
})

describe('updateSeriesOccurrencesFor and fixed rows', () => {
  const EDITED = {
    seriesId: SERIES_ID,
    startAt: new Date('2026-01-05T14:00:00.000Z'),
    endAt: new Date('2026-01-05T15:00:00.000Z'),
    allDay: false,
    fixed: false,
  }
  const SERIES_OWNED_BY_B = {
    op: 'and',
    args: [
      { op: 'eq', col: 'eventSeries.id', val: SERIES_ID },
      { op: 'eq', col: 'eventSeries.userId', val: USER_B },
    ],
  }
  /** The edited row and its series' upcoming pending rows: what the write reaches. */
  const TARGETS = {
    op: 'and',
    args: [
      { op: 'eq', col: 'events.userId', val: USER_B },
      { op: 'eq', col: 'events.seriesId', val: SERIES_ID },
      {
        op: 'or',
        args: [
          { op: 'eq', col: 'events.id', val: EVENT_ID },
          {
            op: 'and',
            args: [
              { op: 'eq', col: 'events.status', val: 'pending' },
              { op: 'gt', col: 'events.startAt', val: expect.any(Date) },
            ],
          },
        ],
      },
    ],
  }

  /** No fixed series row, as a condition inside a write. */
  const NO_FIXED_SERIES_ROW = {
    op: 'notExists',
    query: expect.objectContaining({
      subquery: {
        op: 'and',
        args: [SERIES_OWNED_BY_B, { op: 'eq', col: 'eventSeries.fixed', val: true }],
      },
    }),
  }
  /**
   * No fixed occurrence of the series, whatever its status or time: a fixed
   * upcoming one that a check-in completed still stops the edit.
   */
  const NO_FIXED_OCCURRENCE = {
    op: 'notExists',
    query: expect.objectContaining({
      subquery: {
        op: 'and',
        args: [
          { op: 'eq', col: 'events.userId', val: USER_B },
          { op: 'eq', col: 'events.seriesId', val: SERIES_ID },
          { op: 'eq', col: 'events.fixed', val: true },
        ],
      },
    }),
  }

  function readEditedAndSeries(edited: Record<string, unknown> = EDITED): void {
    mockSelectWhere.mockImplementation((predicate: unknown) => ({
      subquery: predicate,
      limit: mockSelectLimit,
    }))
    mockSelectLimit.mockResolvedValueOnce([edited]).mockResolvedValueOnce([
      {
        freq: 'weekly',
        weekdays: [1],
        dayOfMonth: null,
        nthOrdinal: null,
        nthWeekday: null,
        month: null,
        startMinutes: 840,
        durationMin: 60,
        timeZone: 'UTC',
        until: null,
        dayVariants: [],
        slots: [],
      },
    ])
  }

  /** The series row still holds the rule read above (#851): a NULL column by `is null`. */
  const RULE_AS_READ = {
    op: 'and',
    args: [
      { op: 'eq', col: 'eventSeries.freq', val: 'weekly' },
      { op: 'eq', col: 'eventSeries.weekdays', val: [1] },
      { op: 'sql' },
      { op: 'sql' },
      { op: 'sql' },
      { op: 'sql' },
      { op: 'eq', col: 'eventSeries.startMinutes', val: 840 },
      { op: 'eq', col: 'eventSeries.durationMin', val: 60 },
      { op: 'eq', col: 'eventSeries.timeZone', val: 'UTC' },
      { op: 'sql' },
      { op: 'eq', col: 'eventSeries.dayVariants', val: [] },
      { op: 'eq', col: 'eventSeries.slots', val: [] },
    ],
  }

  describe('with the time the form saw', () => {
    const MOVED = { startAt: '2026-01-05T16:00:00.000Z', endAt: '2026-01-05T17:00:00.000Z' }
    const SEEN = {
      startAt: '2026-01-05T14:00:00.000Z',
      endAt: '2026-01-05T15:00:00.000Z',
      allDay: false,
    }

    it('writes nothing and names the stored time when that is another', async () => {
      mockSelectLimit.mockResolvedValueOnce([{ ...EDITED, fixed: true, allDay: true }])

      const result = await updateSeriesOccurrencesFor(USER_B, {
        eventId: EVENT_ID,
        ...MOVED,
        timeSeen: SEEN,
      })

      expect(result).toEqual({ error: TIME_CHANGED_ELSEWHERE, current: { ...SEEN, allDay: true } })
      expect(mockSelect).toHaveBeenCalledTimes(1)
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('goes on to its other checks over that same time', async () => {
      readEditedAndSeries({ ...EDITED, fixed: true })

      const result = await updateSeriesOccurrencesFor(USER_B, {
        eventId: EVENT_ID,
        ...MOVED,
        timeSeen: SEEN,
      })

      expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    })
  })

  it('refuses to move a fixed occurrence without allowFixed', async () => {
    readEditedAndSeries({ ...EDITED, fixed: true })

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      startAt: '2026-01-05T16:00:00.000Z',
      endAt: '2026-01-05T17:00:00.000Z',
    })

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('with unlessFixed, makes both UPDATEs conditional on no row of the series being fixed', async () => {
    readEditedAndSeries()
    mockUpdateReturning
      .mockResolvedValueOnce([{ id: EVENT_ID }])
      .mockResolvedValueOnce([{ id: SERIES_ID }])

    const result = await updateSeriesOccurrencesFor(
      USER_B,
      { eventId: EVENT_ID, fields: { title: 'Renamed' } },
      { unlessFixed: true },
    )

    expect(result).toEqual({ data: { count: 1 } })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [
        TARGETS,
        { op: 'eq', col: 'events.fixed', val: false },
        NO_FIXED_SERIES_ROW,
        NO_FIXED_OCCURRENCE,
      ],
    })
    // The series row's own write carries the rule too, and only while the
    // series holds the rule it was read with (#851).
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        {
          op: 'and',
          args: [
            SERIES_OWNED_BY_B,
            { op: 'eq', col: 'eventSeries.fixed', val: false },
            NO_FIXED_OCCURRENCE,
          ],
        },
        RULE_AS_READ,
      ],
    })
    expect(mockUpdateReturning).toHaveBeenCalledTimes(2)
  })

  it('sends the series row’s UPDATE and the occurrences’ in one batch, the series row first', async () => {
    readEditedAndSeries()
    mockUpdateReturning
      .mockResolvedValueOnce([{ id: EVENT_ID }])
      .mockResolvedValueOnce([{ id: SERIES_ID }])

    await updateSeriesOccurrencesFor(
      USER_B,
      { eventId: EVENT_ID, fields: { title: 'Renamed' } },
      { unlessFixed: true },
    )

    // Built occurrences first, then the series row; sent the series row first
    // (#446): a sweep that read the old row fails its claim on the new stamp.
    expect(mockUpdate.mock.calls.map(([table]) => table)).toEqual([events, eventSeries])
    const [occurrences, seriesRow] = mockReturningResults()
    expect(mockBatch).toHaveBeenCalledTimes(1)
    const sent = mockBatch.mock.calls[0]![0]
    expect(sent).toHaveLength(6)
    expect(sent[0]).toBe(seriesRow)
    // The commit point (#851), before any occurrence write: it reads the
    // series row by id and owner, and fails the batch when another wrote it.
    expect(sent[1]).toEqual(expect.objectContaining({ subquery: SERIES_OWNED_BY_B }))
    expect(mockSelect).toHaveBeenLastCalledWith({ held: { op: 'sql' } })
    // A new title: how the sessions stood is kept before the first occurrence
    // write, and what takes the title is held to it after the last one.
    expect(sent[2]).toBe(TITLES_STOOD)
    expect(sent[3]).toBe(occurrences)
    expect(sent[4]).toBe(TITLES_TIGHTENED)
    // The second commit point, after the last event write: it fails the batch
    // when a row fixed or unfixed meanwhile parted the two UPDATEs' answers.
    expect(sent[5]).toEqual(expect.objectContaining({ subquery: SERIES_OWNED_BY_B }))
    expect(mockSelect).toHaveBeenCalledWith({ alike: { op: 'sql' } })
  })

  it('answers a rule changed since the read as a failed edit, logged as such (#851)', async () => {
    readEditedAndSeries()
    mockBatch.mockRejectedValueOnce(
      new DrizzleQueryError(
        'select 1',
        [],
        Object.assign(new Error('division by zero'), { name: 'NeonDbError', code: '22012' }),
      ),
    )

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { title: 'Renamed' },
    })

    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
    expect(revalidatePath).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'NeonDbError', ruleChanged: true },
      'All in series update failed',
    )
  })

  it('logs only the class name when the batch throws: the error carries the title', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    readEditedAndSeries()
    const failure = Object.assign(
      new Error('Failed query: update "event_series" set "title" = $1 params: a secret title'),
      { name: 'DrizzleQueryError', params: ['a secret title', SERIES_ID, USER_B] },
    )
    mockBatch.mockRejectedValueOnce(failure)

    const result = await updateSeriesOccurrencesFor(
      USER_B,
      { eventId: EVENT_ID, fields: { title: 'a secret title' } },
      { unlessFixed: true },
    )

    // One transaction: nothing changed, so nothing to refresh.
    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
    expect(revalidatePath).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'DrizzleQueryError', ruleChanged: false },
      'All in series update failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('logs the driver error name of a drizzle-wrapped failure (#665)', async () => {
    readEditedAndSeries()
    mockBatch.mockRejectedValueOnce(
      new DrizzleQueryError('select 1', [], new RangeError('driver failure')),
    )

    await updateSeriesOccurrencesFor(
      USER_B,
      { eventId: EVENT_ID, fields: { title: 'Renamed' } },
      { unlessFixed: true },
    )

    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'RangeError', ruleChanged: false },
      'All in series update failed',
    )
  })

  it('logs a thrown value that is no Error as unknown, on the occurrences-only path too', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    readEditedAndSeries()
    // The time as it was and no field: nothing for the series row, the occurrences' UPDATE alone.
    mockUpdateReturning.mockRejectedValueOnce('a secret title')

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      startAt: EDITED.startAt.toISOString(),
      endAt: EDITED.endAt.toISOString(),
    })

    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
    expect(mockBatch).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, seriesId: SERIES_ID, errorName: 'unknown', ruleChanged: false },
      'All in series update failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret')
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('with unlessFixed, refuses a change that is not a move: both UPDATEs carry the condition', async () => {
    // Nothing was fixed when the tool looked; a row was fixed before the batch ran.
    readEditedAndSeries()
    mockUpdateReturning.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    const result = await updateSeriesOccurrencesFor(
      USER_B,
      { eventId: EVENT_ID, fields: { title: 'Renamed' } },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    ['is fixed when a target still stands', [[{ id: EVENT_ID }]], FIXED_EVENT_ERROR],
    ['is a failed edit when none is left', [[], [{ id: SERIES_ID }]], SERIES_EDIT_FAILED],
    ['is not found when the series is gone too', [[], []], NOT_FOUND],
  ])('with unlessFixed, unchanged times that wrote no row: %s', async (_what, left, error) => {
    readEditedAndSeries()
    for (const rows of left) mockSelectLimit.mockResolvedValueOnce(rows)
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateSeriesOccurrencesFor(
      USER_B,
      {
        eventId: EVENT_ID,
        startAt: EDITED.startAt.toISOString(),
        endAt: EDITED.endAt.toISOString(),
      },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error })
    expect(mockBatch).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('without it, a fixed series’ title still changes: the app’s behaviour', async () => {
    readEditedAndSeries({ ...EDITED, fixed: true })
    mockUpdateReturning
      .mockResolvedValueOnce([{ id: EVENT_ID }])
      .mockResolvedValueOnce([{ id: SERIES_ID }])

    const result = await updateSeriesOccurrencesFor(
      USER_B,
      { eventId: EVENT_ID, fields: { title: 'Renamed' } },
      {},
    )

    expect(result).toEqual({ data: { count: 1 } })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, TARGETS)
    expect(mockUpdate).toHaveBeenCalledTimes(2)
    // The app's series write: by id and owner alone, but only while it holds
    // the rule as read (#851).
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [SERIES_OWNED_BY_B, RULE_AS_READ],
    })
  })

  it.each([
    ['with unlessFixed', { unlessFixed: true }],
    ['without it', {}],
  ])(
    '%s, a series gone since the read, its events with it, is Not found',
    async (_mode, options) => {
      readEditedAndSeries(EDITED)
      // The series row's write, the read that the row stands, the occurrences'.
      mockBatch.mockResolvedValueOnce([[], [], []])

      expect(
        await updateSeriesOccurrencesFor(
          USER_B,
          { eventId: EVENT_ID, fields: { title: 'Renamed' } },
          options,
        ),
      ).toEqual({ error: NOT_FOUND })
      expect(revalidatePath).not.toHaveBeenCalled()
    },
  )
})
