import { beforeEach, describe, expect, it, vi } from 'vitest'

// The calendar's Duplicate sends the source event's id (`duplicateOf`) with
// each copy, on all three create paths: createEvent (one copy), createEvents
// (several days) and createDaySeries (a day series). The action reads that
// source for the session user and writes each sharing field as the stricter of
// the requested value and the source's current one, so a source tightened
// after the page loaded caps its copy. A source the session user does not own,
// or one that is gone, caps it at private with both switches off. The session
// comes only from auth(); the read's WHERE names the session user, never a
// value from the input.

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() => vi.fn())
const mockInsert = vi.hoisted(() => vi.fn())
const mockSourceWhere = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())
const mockBatch = vi.hoisted(() => vi.fn())
const mockPlanSeriesGeneration = vi.hoisted(() => vi.fn())
const PREFS_TABLE = vi.hoisted(() => ({ userId: 'calendarPrefs.userId' }))

vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }) }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('@/server/google-import/links', () => ({ isImportedSeries: vi.fn(async () => false) }))
// A delete's own statement for the import: src/server/google-import/merge-links.test.ts.
vi.mock('@/server/google-import/merge-links', () => ({ listAgain: vi.fn() }))
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: { op: 'seriesStamp' } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({ db: { insert: mockInsert, select: mockSelect, batch: mockBatch } }))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    visibility: 'events.visibility',
    locationVisible: 'events.locationVisible',
    descriptionVisible: 'events.descriptionVisible',
  },
  eventSeries: { id: 'eventSeries.id', userId: 'eventSeries.userId' },
  calendarPrefs: PREFS_TABLE,
}))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
}))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: mockPlanSeriesGeneration }))

import { createEvents } from '@/server/actions/chat-mutations'
import { createEvent } from '@/server/actions/events'
import { createDaySeries } from '@/server/actions/series'

const SESSION_USER = 'user-123'
const SOURCE_ID = '11111111-2222-4333-8444-555555555555'
/** An event id Postgres holds under another user: the scoped read returns no row for it. */
const FOREIGN_ID = '99999999-8888-4777-8666-555555555555'

/** What the client asks for: everything shared. */
const ASKED_OPEN = { visibility: 'public', locationVisible: true, descriptionVisible: true }
const SHARES_NOTHING = { visibility: 'private', locationVisible: false, descriptionVisible: false }

const DAY_SERIES = {
  title: 'Run',
  startMinutes: 540,
  durationMin: 30,
  weekdays: [1, 3],
  timeZone: 'UTC',
  anchorStartAt: '2027-01-04T09:00:00Z',
  until: '2027-01-06T23:59:00Z',
}

/** The source's sharing as stored now: whatever the page saw when it loaded. */
function sourceNow(sharing: Record<string, unknown>): void {
  mockSourceWhere.mockResolvedValue([{ id: SOURCE_ID, ...sharing }])
}

function insertedOne(): Record<string, unknown> {
  return mockInsertValues.mock.calls[0]![0] as Record<string, unknown>
}

function insertedMany(): Record<string, unknown>[] {
  return mockInsertValues.mock.calls[0]![0] as Record<string, unknown>[]
}

beforeEach(() => {
  vi.clearAllMocks()
  mockInsertReturning.mockResolvedValue([{ id: 'row-1' }])
  mockInsertValues.mockReturnValue({
    returning: mockInsertReturning,
    onConflictDoNothing: () => ({ returning: mockInsertReturning }),
  })
  mockInsert.mockReturnValue({ values: mockInsertValues })
  mockSourceWhere.mockResolvedValue([])
  // The prefs read ends in `.limit(1)`; the source read is the WHERE itself.
  mockSelect.mockReturnValue({
    from: (table: unknown) =>
      table === PREFS_TABLE
        ? { where: () => ({ limit: async () => [] }) }
        : { where: mockSourceWhere },
  })
  mockPlanSeriesGeneration.mockResolvedValue({ rows: [], generatedThrough: new Date(0) })
  mockBatch.mockResolvedValue([[{ id: 'series-1' }]])
})

describe('createEvent — a Duplicate is capped at its source', () => {
  it.each([
    ['the level', { visibility: 'friends', locationVisible: true, descriptionVisible: true }],
    ['the location', { visibility: 'public', locationVisible: false, descriptionVisible: true }],
    ['the description', { visibility: 'public', locationVisible: true, descriptionVisible: false }],
  ])('writes the source’s stricter %s over the request', async (_field, source) => {
    sourceNow(source)

    await createEvent({ title: 'Copy', ...ASKED_OPEN, duplicateOf: SOURCE_ID })

    expect(insertedOne()).toMatchObject(source)
  })

  it('keeps the stricter request over a looser source', async () => {
    sourceNow(ASKED_OPEN)
    const asked = { visibility: 'busy', locationVisible: false, descriptionVisible: false }

    await createEvent({ title: 'Copy', ...asked, duplicateOf: SOURCE_ID })

    expect(insertedOne()).toMatchObject(asked)
  })

  it('reads the source for the session user only', async () => {
    await createEvent({ title: 'Copy', ...ASKED_OPEN, duplicateOf: SOURCE_ID })

    expect(mockSourceWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: SESSION_USER },
        { op: 'inArray', col: 'events.id', val: [SOURCE_ID] },
      ],
    })
  })

  it("shares nothing when the source is another user's event", async () => {
    const result = await createEvent({ title: 'Copy', ...ASKED_OPEN, duplicateOf: FOREIGN_ID })

    expect(result).toEqual({ data: { id: 'row-1' } })
    expect(insertedOne()).toMatchObject(SHARES_NOTHING)
  })

  it('shares nothing when the source is gone, and still creates the copy', async () => {
    const result = await createEvent({ title: 'Copy', ...ASKED_OPEN, duplicateOf: SOURCE_ID })

    expect(result).toEqual({ data: { id: 'row-1' } })
    expect(insertedOne()).toMatchObject(SHARES_NOTHING)
  })

  it('shares nothing for an id that is no event id, and still creates the copy', async () => {
    const result = await createEvent({ title: 'Copy', ...ASKED_OPEN, duplicateOf: 'chip-1' })

    expect(result).toEqual({ data: { id: 'row-1' } })
    expect(insertedOne()).toMatchObject(SHARES_NOTHING)
    expect(mockSourceWhere).not.toHaveBeenCalled()
  })

  it('reads no source for a create that is no duplicate', async () => {
    await createEvent({ title: 'New', ...ASKED_OPEN })

    expect(insertedOne()).toMatchObject(ASKED_OPEN)
    expect(mockSourceWhere).not.toHaveBeenCalled()
  })
})

describe('createEvents — every copy is capped at its source', () => {
  it("writes each row with the source's current sharing, in one read", async () => {
    const source = { visibility: 'private', locationVisible: false, descriptionVisible: false }
    sourceNow(source)

    await createEvents({
      events: [
        { title: 'Copy', ...ASKED_OPEN, duplicateOf: SOURCE_ID },
        { title: 'Copy', ...ASKED_OPEN, duplicateOf: SOURCE_ID },
      ],
    })

    expect(mockSourceWhere).toHaveBeenCalledTimes(1)
    const rows = insertedMany()
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(row).toMatchObject({ userId: SESSION_USER, ...source })
  })

  it("shares nothing for another user's event", async () => {
    await createEvents({
      events: [{ title: 'Copy', ...ASKED_OPEN, duplicateOf: FOREIGN_ID }],
    })

    expect(mockSourceWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: SESSION_USER },
        { op: 'inArray', col: 'events.id', val: [FOREIGN_ID] },
      ],
    })
    expect(insertedMany()[0]).toMatchObject(SHARES_NOTHING)
  })

  it('leaves rows that are no duplicate as asked', async () => {
    await createEvents({ events: [{ title: 'A', ...ASKED_OPEN }] })

    expect(insertedMany()[0]).toMatchObject(ASKED_OPEN)
    expect(mockSourceWhere).not.toHaveBeenCalled()
  })
})

describe('createDaySeries — a Duplicate laid over several days is capped at its source', () => {
  it("writes the series with the source's current sharing", async () => {
    const source = { visibility: 'busy', locationVisible: true, descriptionVisible: false }
    sourceNow(source)

    await createDaySeries({ ...DAY_SERIES, ...ASKED_OPEN, duplicateOf: SOURCE_ID })

    expect(insertedOne()).toMatchObject({ userId: SESSION_USER, ...source })
    // The occurrences are planned from that row.
    expect(mockPlanSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining(source),
      expect.any(Date),
      expect.anything(),
      { sharingChoices: [] },
    )
  })

  it("shares nothing for another user's event", async () => {
    await createDaySeries({ ...DAY_SERIES, ...ASKED_OPEN, duplicateOf: FOREIGN_ID })

    expect(insertedOne()).toMatchObject(SHARES_NOTHING)
  })

  it('reads no source for a day series that is no duplicate', async () => {
    await createDaySeries({ ...DAY_SERIES, ...ASKED_OPEN })

    expect(insertedOne()).toMatchObject(ASKED_OPEN)
    expect(mockSourceWhere).not.toHaveBeenCalled()
  })
})
