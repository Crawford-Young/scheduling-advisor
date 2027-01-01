import type * as SharingChoices from '@/server/core/sharing-choices'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// cybond-specs#26 part 2: "All in series" applies one occurrence's edit to the
// edited event and its series' FUTURE PENDING occurrences, for the session
// user only. The drizzle-orm mock builds plain objects, so each test can read
// back exactly which rows a WHERE names.

// Reads: select(...).from(table).where(...).limit(1)
const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockSelectLimit }))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

// Writes: update(table).set(values).where(...)[.returning(...)]
const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() =>
  vi
    .fn()
    .mockImplementation(() =>
      Object.assign(Promise.resolve(undefined), { returning: mockUpdateReturning }),
    ),
)
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))
// The series row's UPDATE and the occurrences' go in one db.batch (#446): its
// statements are the builders above, so it answers their results in order.
// The one select in a batch is its commit point (`ruleWriteHeld`): it answers
// a row, as Postgres does while the series stands.
const mockBatch = vi.hoisted(() =>
  vi.fn((queries: readonly (PromiseLike<unknown> | { readonly limit?: unknown })[]) =>
    Promise.all(queries.map((query) => (query && 'limit' in query ? [{ held: 1 }] : query))),
  ),
)

const mockLimit = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('@/server/core/series-merge-sharing', () => ({
  sharingSetMark: vi.fn((userId: string, seriesId: string) => ({ op: 'mark', userId, seriesId })),
  addedSharingSet: vi.fn(() => ({ op: 'addedMark' })),
  heldTo: vi.fn((sent: Record<string, unknown>) => sent),
  writtenHere: vi.fn(() => ({ op: 'writtenHere' })),
  addedToSeries: vi.fn(() => ({ op: 'addedToSeries' })),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: mockSelect, update: mockUpdate, batch: mockBatch, delete: vi.fn() },
}))
vi.mock('@/server/google-import/links', () => ({ isImportedSeries: vi.fn(async () => false) }))
// A delete's own statement for the import: src/server/google-import/merge-links.test.ts.
vi.mock('@/server/google-import/merge-links', () => ({ listAgain: vi.fn() }))
// What a save records beside its write is sharing-choices.test.ts's.
vi.mock('@/server/core/sharing-choices', async (original) => ({
  ...(await original<typeof SharingChoices>()),
  openedSharing: vi.fn(async () => null),
}))
vi.mock('@/db/schema', () => ({
  events: {
    _: 'events',
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    status: 'events.status',
    fixed: 'events.fixed',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    allDay: 'events.allDay',
    remindMinutesBefore: 'events.remindMinutesBefore',
    reminderSentAt: 'events.reminderSentAt',
    details: 'events.details',
  },
  eventSeries: {
    _: 'eventSeries',
    details: 'eventSeries.details',
    visibility: 'eventSeries.visibility',
    locationVisible: 'eventSeries.locationVisible',
    descriptionVisible: 'eventSeries.descriptionVisible',
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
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
    fixed: 'eventSeries.fixed',
    startsAt: 'eventSeries.startsAt',
    generatedThrough: 'eventSeries.generatedThrough',
    importOffsetMin: 'eventSeries.importOffsetMin',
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
  getTableColumns: (table: object) => table,
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  or: vi.fn((...args: unknown[]) => (args.length === 0 ? undefined : { op: 'or', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  ne: vi.fn((col: unknown, val: unknown) => ({ op: 'ne', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  inArray: vi.fn((col: unknown, vals: unknown) => ({ op: 'inArray', col, vals })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))

import { updateSeriesOccurrences } from '@/server/actions/event-bulk'
import { SERIES_EDIT_FAILED } from '@/server/core/series-edit'
import { sharingSetMark } from '@/server/core/series-merge-sharing'
import { SERIES_STAMP } from '@/server/series-stamp'
import { zoneClock, zoneInstant } from '@/server/zone-clock'
import type { Column, SQL } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/report-error'
import { SERIES_DAYS_ERROR, SERIES_FIXED_ERROR } from '@/lib/schemas/event-bulk'

const EVENT = '550e8400-e29b-41d4-a716-446655440000'
const SERIES = '550e8400-e29b-41d4-a716-4466554400aa'
const NOW = new Date('2026-01-01T12:00:00.000Z')
// The edited occurrence, stored Monday 09:00–10:00 UTC.
const STORED_START = '2026-01-05T09:00:00.000Z'
const STORED_END = '2026-01-05T10:00:00.000Z'
const HOUR_S = 3600
const DAY_S = 86_400
const DAY_MS = DAY_S * 1000
/** The stored rule's start: 04:00 in the series' zone. */
const STORED_START_MINUTES = 240

interface EditedRow {
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly fixed: boolean
}

function edited(overrides: Partial<EditedRow> = {}): EditedRow {
  return {
    seriesId: SERIES,
    startAt: new Date(STORED_START),
    endAt: new Date(STORED_END),
    allDay: false,
    fixed: false,
    ...overrides,
  }
}

/**
 * The series' stored rule, matching the edited row: weekly on Mondays at 04:00
 * New York time (09:00 UTC in January) for an hour.
 */
function storedRule(
  timeZone: string | null,
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    freq: 'weekly',
    weekdays: [1],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: STORED_START_MINUTES,
    durationMin: 60,
    timeZone,
    until: null,
    dayVariants: [],
    slots: [],
    ...overrides,
  }
}

/**
 * Queues the reads in call order: the edited row, its series (rule), then —
 * only for a time change without allowFixed — the fixed probe.
 */
function reads(
  row: EditedRow | null = edited(),
  timeZone: string | null = 'America/New_York',
  fixedRows: readonly { id: string }[] = [],
  rule: Readonly<Record<string, unknown>> = {},
): void {
  mockSelectLimit
    .mockResolvedValueOnce(row === null ? [] : [row])
    .mockResolvedValueOnce([storedRule(timeZone, rule)])
    .mockResolvedValueOnce(fixedRows)
}

const USER = { op: 'eq', col: 'events.userId', val: 'user-123' }

/** The batch's commit point (#851): a select after the reads, failing it when the rule changed. */
const COMMIT_POINT = { held: expect.objectContaining({ op: 'sql', text: '1 / (?)::int' }) }

/** The series row still holds `storedRule(timeZone)`, as `reads()` answers it (#851). */
function ruleAsRead(timeZone: string): unknown {
  const isNull = (column: string) => ({ op: 'sql', text: '? is null', values: [column] })
  return {
    op: 'and',
    args: [
      { op: 'eq', col: 'eventSeries.freq', val: 'weekly' },
      { op: 'eq', col: 'eventSeries.weekdays', val: [1] },
      isNull('eventSeries.dayOfMonth'),
      isNull('eventSeries.nthOrdinal'),
      isNull('eventSeries.nthWeekday'),
      isNull('eventSeries.month'),
      { op: 'eq', col: 'eventSeries.startMinutes', val: STORED_START_MINUTES },
      { op: 'eq', col: 'eventSeries.durationMin', val: 60 },
      { op: 'eq', col: 'eventSeries.timeZone', val: timeZone },
      isNull('eventSeries.until'),
      { op: 'eq', col: 'eventSeries.dayVariants', val: [] },
      { op: 'eq', col: 'eventSeries.slots', val: [] },
    ],
  }
}

/** The rows "All in series" may touch: the edited one, or this series' future pending ones. */
const TARGETS = {
  op: 'and',
  args: [
    USER,
    { op: 'eq', col: 'events.seriesId', val: SERIES },
    {
      op: 'or',
      args: [
        { op: 'eq', col: 'events.id', val: EVENT },
        {
          op: 'and',
          args: [
            { op: 'eq', col: 'events.status', val: 'pending' },
            { op: 'gt', col: 'events.startAt', val: NOW },
          ],
        },
      ],
    },
  ],
}

/** `column`'s own wall clock in `zone`. */
function ownWall(column: unknown, zone: string): unknown {
  return zoneClock(zone)(column as Column)
}

/**
 * The wall clock `wall` in `zone` resolved to an instant as generation resolves
 * it (ends #435, starts #555): a repeated time at its first occurrence, a
 * skipped one at the gap's end. Not Postgres's own `AT TIME ZONE`, which reads
 * both an hour later. `keepDay` is a start's: moved back when the gap ends the
 * day, where an end keeps the gap's end (#579, generation's `slotEnd`).
 */
function resolvedAt(wall: unknown, zone: string, keepDay = true): unknown {
  return zoneInstant(zone)(wall as SQL, keepDay)
}

/**
 * `column`'s wall clock as a move reads it (#561): the rule's own time on the
 * row's day when generation resolves that to the row, else the row's own.
 */
function ruleWall(column: string, zone: string, ruleMinutes: number): unknown {
  const ruleSlot = resolvedAt(expect.objectContaining({ op: 'sql', text: 'rule_wall' }), zone)
  return expect.objectContaining({
    op: 'sql',
    values: [ruleSlot, column, ruleMinutes, ownWall(column, zone)],
  })
}

/** The wall clock `base` plus `secs`, resolved in `zone` as generation resolves a start. */
function generationAt(base: unknown, zone: string, secs: number): unknown {
  return resolvedAt(expect.objectContaining({ op: 'sql', values: [base, secs] }), zone)
}

/**
 * An end `secs` after `start` on the wall clock in `zone`: measured from
 * `asked`, the start's wall clock as asked, or from `start`'s own when a gap
 * moved it later (#584, generation's `slotEnd`), and resolved as generation
 * resolves an end (#579).
 */
function generationEndAt(asked: unknown, start: unknown, zone: string, secs: unknown): unknown {
  const from = expect.objectContaining({
    op: 'sql',
    text: 'GREATEST(?, ?)',
    values: [asked, ownWall(start, zone)],
  })
  return resolvedAt(expect.objectContaining({ op: 'sql', values: [from, secs] }), zone, false)
}

/** The wall clock a moved row moves from: its own on the edited row, else the rule's (#561). */
function movedFrom(zone: string, ruleMinutes: number): unknown {
  return expect.objectContaining({
    op: 'sql',
    values: [
      { op: 'eq', col: 'events.id', val: EVENT },
      ownWall('events.startAt', zone),
      ruleWall('events.startAt', zone, ruleMinutes),
    ],
  })
}

/** A moved row's start: its wall clock plus the shift, resolved as generation resolves it. */
function movedStart(zone: string, shift: number, ruleMinutes = STORED_START_MINUTES): unknown {
  return generationAt(movedFrom(zone, ruleMinutes), zone, shift)
}

/** `at`'s local day, by offsets worked out here: the statement names no zone. */
function localDay(at: unknown): unknown {
  return expect.objectContaining({
    op: 'sql',
    text: 'floor((extract(epoch from ?) + ?) / ?::int)::int',
    values: [
      at,
      expect.objectContaining({
        op: 'sql',
        values: [expect.any(String), at, expect.any(String), at],
      }),
      DAY_S,
    ],
  })
}

/** `at`, failing the batch where `sameDay` does not hold. */
function whileOnDay(at: unknown, sameDay: unknown): unknown {
  return { op: 'sql', text: "? + interval '0' * (1 / (?)::int)", values: [at, sameDay] }
}

/**
 * A start moved within the day, as read: `start` as worked out for the row, held
 * to the local day the row is on when the save reaches it.
 */
function keptOnDay(start: unknown): unknown {
  const landing = { op: 'sql', text: 'landing.at', values: [] }
  const sameDay = {
    op: 'sql',
    text: '? is not distinct from ?',
    values: [localDay(landing), localDay('events.startAt')],
  }
  return {
    op: 'sql',
    text: '(select ? from (select ? as at offset 0) as landing)',
    values: [whileOnDay(landing, sameDay), start],
  }
}

/** The series' start or mark, moved as its rows are (#555, #561). */
function seriesMoved(column: string, zone: string, shift: number): unknown {
  return generationAt(ruleWall(column, zone, STORED_START_MINUTES), zone, shift)
}

/**
 * A resized row's end (#393): the wall-clock end when it is after `start`,
 * else `start` plus the length as real time. An end read at the first of a
 * repeated hour can stand before a start stored at the second.
 */
function endAfter(start: unknown, end: unknown, length: number): unknown {
  return expect.objectContaining({ op: 'sql', values: [end, start, end, start, length] })
}

/**
 * A moved row's end: the new length after its new start on the wall clock,
 * measured from its wall clock plus the shift, or from the new start's own when
 * a gap moved it later (#584). Always after the new start, so no fallback.
 */
function movedEnd(
  zone: string,
  shift: number,
  length: unknown,
  ruleMinutes = STORED_START_MINUTES,
): unknown {
  const asked = expect.objectContaining({
    op: 'sql',
    values: [movedFrom(zone, ruleMinutes), shift],
  })
  return generationEndAt(asked, movedStart(zone, shift, ruleMinutes), zone, length)
}

/**
 * A resized row's end, after its start as stored: from the wall clock a move
 * reads it at (#563), so a row at a skipped rule time ends where generation does.
 */
function resizedEnd(zone: string, length: number, ruleMinutes = STORED_START_MINUTES): unknown {
  return endAfter(
    'events.startAt',
    generationEndAt(movedFrom(zone, ruleMinutes), 'events.startAt', zone, length),
    length,
  )
}

/** `reminder_sent_at` cleared only where the row's lead time differs from `lead` (#509). */
function rearmedIfChanged(lead: number | null): unknown {
  return expect.objectContaining({
    op: 'sql',
    values: ['events.remindMinutesBefore', lead, 'events.reminderSentAt'],
  })
}

/** The series' offset from Google's frame, plus a move's `minutes` (#474). */
function offsetAdded(minutes: number): unknown {
  return { op: 'sql', text: '? + ?', values: ['eventSeries.importOffsetMin', minutes] }
}

const MOVE = {
  eventId: EVENT,
  startAt: '2026-01-05T10:00:00.000Z',
  endAt: '2026-01-05T11:30:00.000Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  for (const m of [mockSelectLimit, mockUpdateReturning, mockLimit, mockUpdateWhere]) m.mockReset()
  mockUpdateWhere.mockImplementation(() =>
    Object.assign(Promise.resolve(undefined), { returning: mockUpdateReturning }),
  )
  mockLimit.mockResolvedValue({ success: true })
  mockUpdateReturning.mockResolvedValue([{ id: EVENT }, { id: 'other' }])
})

afterEach(() => {
  vi.useRealTimers()
})

describe('updateSeriesOccurrences guards', () => {
  it('returns Unauthorized without a session and never reads', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'Unauthorized' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate limited', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'Too many requests' })
    expect(mockLimit).toHaveBeenCalledWith('user-123')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('rejects invalid input before reading anything', async () => {
    for (const input of [
      { ...MOVE, eventId: 'nope' },
      { ...MOVE, userId: 'other-user' },
      { eventId: EVENT, startAt: MOVE.startAt },
      { eventId: EVENT, endAt: MOVE.endAt },
      { ...MOVE, endAt: MOVE.startAt },
      { eventId: EVENT, allDay: true },
      { eventId: EVENT },
      { eventId: EVENT, fields: {} },
      { eventId: EVENT, fields: { title: '' } },
      { eventId: EVENT, fields: { tracked: true } },
      { eventId: EVENT, fields: { startAt: MOVE.startAt } },
    ]) {
      const result = await updateSeriesOccurrences(input)
      expect(result, JSON.stringify(input)).toHaveProperty('error')
      expect((result as { error: unknown }).error).not.toBe('Not found')
    }
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("reads the edited event by id AND the session user, and refuses another user's", async () => {
    reads(null)
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'Not found' })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [{ op: 'eq', col: 'events.id', val: EVENT }, USER],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses an event that belongs to no series', async () => {
    reads(edited({ seriesId: null }))
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'This event is not in a series' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("reads the series by id AND the session user, and refuses one that isn't theirs", async () => {
    mockSelectLimit.mockResolvedValueOnce([edited()]).mockResolvedValueOnce([])
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'Not found' })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        { op: 'eq', col: 'eventSeries.id', val: SERIES },
        { op: 'eq', col: 'eventSeries.userId', val: 'user-123' },
      ],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses a time change for an event with no stored time', async () => {
    reads(edited({ startAt: null, endAt: null }))
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'This event has no time' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('updateSeriesOccurrences — time', () => {
  it("shifts the edited event and the series' future pending occurrences in one statement", async () => {
    reads()
    const result = await updateSeriesOccurrences(MOVE)
    expect(result).toEqual({ data: { count: 2 } })

    expect(mockUpdate).toHaveBeenNthCalledWith(1, expect.objectContaining({ _: 'events' }))
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, TARGETS)
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    // Start: one wall-clock hour later in the series' zone, on every row,
    // resolved as generation resolves a slot (#555).
    expect(set.startAt).toEqual(keptOnDay(movedStart('America/New_York', HOUR_S)))
    // End: the row's own wall clock plus the shift and the edited event's new
    // wall-clock length (1.5 h), resolved in the series' zone (#393).
    expect(set.endAt).toEqual(movedEnd('America/New_York', HOUR_S, HOUR_S * 1.5))
    // A moved start re-arms each reminder; allDay was not sent, so it stays.
    expect(set.reminderSentAt).toBeNull()
    expect(set).not.toHaveProperty('allDay')
    expect(set.updatedAt).toEqual(NOW)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('shifts in UTC when the series has no zone', async () => {
    reads(edited(), null)
    await updateSeriesOccurrences(MOVE)
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(set.startAt).toEqual(keptOnDay(movedStart('UTC', HOUR_S)))
  })

  it('keeps the reminder armed on a resize that leaves the start alone', async () => {
    reads()
    await updateSeriesOccurrences({ ...MOVE, startAt: STORED_START })
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    // No shift: start_at is never rewritten (re-resolving a repeated hour would
    // pick the first and move the row an hour); each end is the row's own start's wall clock plus the
    // new wall-clock length, resolved in the series' zone (#393).
    expect(set).not.toHaveProperty('startAt')
    expect(set.endAt).toEqual(resizedEnd('America/New_York', HOUR_S * 2.5))
    expect(set).not.toHaveProperty('reminderSentAt')
    // No shift: the series' start and mark stay where they are.
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      startMinutes: 240,
      durationMin: 150,
      updatedAt: SERIES_STAMP,
    })
  })

  // #393: the edited length is wall-clock time in the series' zone, so every
  // row ends at the shown time even when the edited night's real length differs.
  describe('across a DST change (America/New_York)', () => {
    async function edit(
      stored: readonly [string, string],
      sent: readonly [string, string],
    ): Promise<{ set: Record<string, unknown>; rule: Record<string, unknown> }> {
      reads(edited({ startAt: new Date(stored[0]), endAt: new Date(stored[1]) }), ZONE, [], {
        weekdays: [0],
        startMinutes: RULE_MINUTES,
      })
      const result = await updateSeriesOccurrences({
        eventId: EVENT,
        startAt: sent[0],
        endAt: sent[1],
      })
      expect(result).toEqual({ data: { count: 2 } })
      return {
        set: mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>,
        rule: mockUpdateSet.mock.calls[1]![0] as Record<string, unknown>,
      }
    }
    const ZONE = 'America/New_York'
    /** The stored rule's start: 01:00. */
    const RULE_MINUTES = 60
    // Sunday 2026-03-08: 01:00 EST is 06:00Z, 03:00 EDT is 07:00Z.
    const SPRING_0100 = '2026-03-08T06:00:00.000Z'
    const SPRING_0130 = '2026-03-08T06:30:00.000Z'
    const SPRING_0300 = '2026-03-08T07:00:00.000Z'
    // Sunday 2026-11-01: the first 01:00 (EDT) is 05:00Z, 02:00 EST is 07:00Z.
    const FALL_0100 = '2026-11-01T05:00:00.000Z'
    const FALL_0130_FIRST = '2026-11-01T05:30:00.000Z'
    const FALL_0115_SECOND = '2026-11-01T06:15:00.000Z'
    const FALL_0200 = '2026-11-01T07:00:00.000Z'

    it('a resize to 01:00–03:00 on the spring-forward night is 2 h, not the 1 real hour', async () => {
      const { set, rule } = await edit([SPRING_0100, SPRING_0130], [SPRING_0100, SPRING_0300])
      expect(set).not.toHaveProperty('startAt')
      expect(set.endAt).toEqual(resizedEnd(ZONE, HOUR_S * 2, RULE_MINUTES))
      expect(rule).toMatchObject({ startMinutes: 60, durationMin: 120 })
    })

    it('a resize to 01:00–02:00 on the fall-back night is 1 h, not the 2 real hours', async () => {
      const { set, rule } = await edit([FALL_0100, FALL_0130_FIRST], [FALL_0100, FALL_0200])
      expect(set).not.toHaveProperty('startAt')
      expect(set.endAt).toEqual(resizedEnd(ZONE, HOUR_S, RULE_MINUTES))
      expect(rule).toMatchObject({ startMinutes: 60, durationMin: 60 })
    })

    it('a move onto 01:00–03:00 on the spring-forward night ends each row 2 h after its new start', async () => {
      // Stored 00:00–00:30 EST (05:00Z–05:30Z), moved an hour later.
      const { set, rule } = await edit(
        ['2026-03-08T05:00:00.000Z', '2026-03-08T05:30:00.000Z'],
        [SPRING_0100, SPRING_0300],
      )
      expect(set.startAt).toEqual(movedStart(ZONE, HOUR_S, RULE_MINUTES))
      expect(set.endAt).toEqual(movedEnd(ZONE, HOUR_S, HOUR_S * 2, RULE_MINUTES))
      expect(rule).toMatchObject({ startMinutes: 120, durationMin: 120 })
    })

    it('a move onto 01:00–02:00 on the fall-back night ends each row 1 h after its new start', async () => {
      // Stored 00:00–00:30 EDT (04:00Z–04:30Z), moved an hour later.
      const { set, rule } = await edit(
        ['2026-11-01T04:00:00.000Z', '2026-11-01T04:30:00.000Z'],
        [FALL_0100, FALL_0200],
      )
      expect(set.startAt).toEqual(movedStart(ZONE, HOUR_S, RULE_MINUTES))
      expect(set.endAt).toEqual(movedEnd(ZONE, HOUR_S, HOUR_S, RULE_MINUTES))
      expect(rule).toMatchObject({ startMinutes: 120, durationMin: 60 })
    })

    it('a move into the skipped hour ends a row from where its new start lands (#584)', async () => {
      // Stored 01:30–02:00 → moved to 03:30–04:00 EDT reads as +1 h on rows off
      // the change night; on it, 01:30 + 1 h is the skipped 02:30, which
      // generation resolves to the gap's end, 03:00 EDT. Its end is measured
      // from there, 03:30 EDT, as generation's `slotEnd` measures it, so it is
      // after the new start with no real-time fallback.
      const { set } = await edit(
        ['2026-03-07T06:30:00.000Z', '2026-03-07T07:00:00.000Z'],
        ['2026-03-07T07:30:00.000Z', '2026-03-07T08:00:00.000Z'],
      )
      // A plain move: each row ends its own length after its new start (#853).
      // A row whose end is where generation ends the rule's hour (a gap
      // stores a swallowed end at the gap's end) keeps that hour; any other
      // keeps its wall-clock span from its rule time, or real time where that
      // reads at or before it (a repeated hour).
      const ruleFrom = ruleWall('events.startAt', ZONE, RULE_MINUTES)
      const wallSpan = expect.objectContaining({
        op: 'sql',
        values: [
          ownWall('events.endAt', ZONE),
          expect.objectContaining({
            text: 'GREATEST(?, ?)',
            values: [ruleFrom, ownWall('events.startAt', ZONE)],
          }),
        ],
      })
      const ownLength = {
        op: 'sql',
        text: '(CASE WHEN ? = ? THEN ? WHEN ? > 0 THEN ? ELSE extract(epoch from (? - ?)) END)::float8',
        values: [
          'events.endAt',
          generationEndAt(ruleFrom, 'events.startAt', ZONE, HOUR_S),
          HOUR_S,
          wallSpan,
          wallSpan,
          'events.endAt',
          'events.startAt',
        ],
      }
      expect(set.endAt).toEqual(movedEnd(ZONE, HOUR_S, ownLength, RULE_MINUTES))
    })

    it('keeps the real length when the repeated hour makes the wall clock run backwards', async () => {
      // The first 01:30 to the second 01:15: 45 real minutes, −15 on the wall clock.
      const { set, rule } = await edit(
        [FALL_0130_FIRST, FALL_0200],
        [FALL_0130_FIRST, FALL_0115_SECOND],
      )
      const FORTY_FIVE_MIN_S = 2700
      expect(set.endAt).toEqual(resizedEnd(ZONE, FORTY_FIVE_MIN_S, RULE_MINUTES))
      expect(rule).toMatchObject({ durationMin: 45 })
    })

    // #208: the first 01:00 (EDT) and the second (EST) read the same on the wall
    // clock, so a drop from one to the other moves the rule by nothing. The
    // edited row still lands where it was dropped; no other row moves.
    describe('a drop on the other 01:00 of the fall-back night', () => {
      const FALL_0100_SECOND = '2026-11-01T06:00:00.000Z'
      const IS_EDITED = { op: 'eq', col: 'events.id', val: EVENT }

      /** `then` on the edited row, `otherwise` on every other target. */
      function onEditedRow(then: unknown, otherwise: unknown): unknown {
        return {
          op: 'sql',
          text: 'CASE WHEN ? THEN ? ELSE ? END',
          values: [IS_EDITED, then, otherwise],
        }
      }

      /** An instant as the SQL takes it, a timestamptz. */
      function instant(iso: string): unknown {
        return { op: 'sql', text: '?::timestamptz', values: [iso] }
      }

      it('moves the edited row alone to the instants sent, and re-arms its reminder', async () => {
        // Stored 01:00–01:30 EDT (05:00Z–05:30Z); dropped on 01:00–02:00 EST
        // (06:00Z–07:00Z): no wall-clock shift, an hour long on the wall clock.
        const { set, rule } = await edit(
          [FALL_0100, FALL_0130_FIRST],
          [FALL_0100_SECOND, FALL_0200],
        )
        // While the row is still on the day it was read on, Sunday 1 November.
        const sameDay = {
          op: 'sql',
          text: '? is not distinct from ?::int',
          values: [localDay('events.startAt'), Date.parse('2026-11-01T00:00:00.000Z') / DAY_MS],
        }
        expect(set.startAt).toEqual(
          onEditedRow(whileOnDay(instant(FALL_0100_SECOND), sameDay), 'events.startAt'),
        )
        expect(set.endAt).toEqual(
          onEditedRow(instant(FALL_0200), resizedEnd(ZONE, HOUR_S, RULE_MINUTES)),
        )
        expect(set.reminderSentAt).toEqual(onEditedRow(null, 'events.reminderSentAt'))
        // The rule keeps its start; the new length is the hour on the wall clock.
        expect(rule).toMatchObject({ startMinutes: 60, durationMin: 60 })
        expect(rule).not.toHaveProperty('startsAt')
      })

      it('re-arms the other rows only where a new lead time changes theirs', async () => {
        reads(
          edited({ startAt: new Date(FALL_0100), endAt: new Date(FALL_0130_FIRST) }),
          ZONE,
          [],
          {
            weekdays: [0],
            startMinutes: RULE_MINUTES,
          },
        )
        const LEAD_MIN = 10
        const result = await updateSeriesOccurrences({
          eventId: EVENT,
          startAt: FALL_0100_SECOND,
          endAt: FALL_0200,
          fields: { remindMinutesBefore: LEAD_MIN },
        })
        expect(result).toEqual({ data: { count: 2 } })
        const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
        expect(set.reminderSentAt).toEqual(onEditedRow(null, rearmedIfChanged(LEAD_MIN)))
      })
    })
  })

  it('carries All day to every row when the edit sends it', async () => {
    reads()
    await updateSeriesOccurrences({ ...MOVE, allDay: true })
    expect(mockUpdateSet.mock.calls[0]![0]).toMatchObject({ allDay: true })
  })

  it('writes no time when the edit sends the stored one', async () => {
    reads()
    await updateSeriesOccurrences({
      eventId: EVENT,
      startAt: STORED_START,
      endAt: STORED_END,
      allDay: false,
      fields: { color: 'blue' },
    })
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(set).not.toHaveProperty('startAt')
    expect(set).not.toHaveProperty('endAt')
    expect(set).not.toHaveProperty('allDay')
    // No time change: no fixed probe (only the edited row and series reads
    // ran, then the batch's commit point).
    expect(mockSelect).toHaveBeenCalledTimes(3)
    expect(mockSelect).toHaveBeenLastCalledWith(COMMIT_POINT)
    // ...and the series row gets the fields, never its rule.
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { color: 'blue', updatedAt: SERIES_STAMP })
  })
})

describe('updateSeriesOccurrences — the series rule', () => {
  it('writes no series row when the sent time is the stored one and no field changes', async () => {
    reads()
    await updateSeriesOccurrences({ eventId: EVENT, startAt: STORED_START, endAt: STORED_END })
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ _: 'events' }))
  })

  const SERIES_WHERE = {
    op: 'and',
    args: [
      { op: 'eq', col: 'eventSeries.id', val: SERIES },
      { op: 'eq', col: 'eventSeries.userId', val: 'user-123' },
    ],
  }

  it("moves the series' rule with its occurrences, in the same batch, user-scoped", async () => {
    reads()
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ data: { count: 2 } })

    expect(mockUpdate).toHaveBeenCalledTimes(2)
    expect(mockUpdate).toHaveBeenNthCalledWith(2, expect.objectContaining({ _: 'eventSeries' }))
    // Monday 04:00 for an hour → Monday 05:00 for an hour and a half.
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      startMinutes: 300,
      durationMin: 90,
      startsAt: seriesMoved('eventSeries.startsAt', 'America/New_York', HOUR_S),
      generatedThrough: seriesMoved('eventSeries.generatedThrough', 'America/New_York', HOUR_S),
      importOffsetMin: offsetAdded(60),
      updatedAt: SERIES_STAMP,
    })
    // Only while it holds the rule it was read with (#851).
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [SERIES_WHERE, ruleAsRead('America/New_York')],
    })
  })

  it('moves the mark and the start with the same SQL as the occurrences', async () => {
    // Moving earlier without moving the mark loses the slot between the new
    // time and the old mark for good; a start left behind floors a later
    // rule edit after the first occurrence. NULL + an interval stays NULL.
    reads(edited(), null)
    await updateSeriesOccurrences({
      eventId: EVENT,
      startAt: '2026-01-05T08:00:00.000Z',
      endAt: '2026-01-05T09:00:00.000Z',
    })
    // The rows' own is that SQL inside the guard that keeps them on their day.
    const { startAt } = mockUpdateSet.mock.calls[0]![0] as { startAt: { values: unknown[] } }
    expect(startAt).toEqual(keptOnDay(movedStart('UTC', -HOUR_S)))
    const occurrence = startAt.values[1] as { text: string }
    const series = mockUpdateSet.mock.calls[1]![0] as Record<string, { text: string }>
    expect(series.generatedThrough?.text).toBe(occurrence.text)
    expect(series.generatedThrough).toEqual(
      seriesMoved('eventSeries.generatedThrough', 'UTC', -HOUR_S),
    )
    expect(series.startsAt?.text).toBe(occurrence.text)
    expect(series.startsAt).toEqual(seriesMoved('eventSeries.startsAt', 'UTC', -HOUR_S))
    expect(series.importOffsetMin).toEqual(offsetAdded(-60))
  })

  it("adds the move's minutes to the series' offset from Google's frame, as the rule rounds them", async () => {
    // #474: Google's skipped slots follow the series by this offset. 40 s
    // past the hour rounds to a minute, as the rule's start does.
    reads(edited(), null)
    await updateSeriesOccurrences({
      eventId: EVENT,
      startAt: '2026-01-05T10:00:40.000Z',
      endAt: '2026-01-05T11:00:40.000Z',
    })
    const series = mockUpdateSet.mock.calls[1]![0] as Record<string, unknown>
    expect(series).toMatchObject({ startMinutes: 301, importOffsetMin: offsetAdded(61) })
  })

  it("moves the rule's weekdays when the move changes the day, in the series' zone", async () => {
    reads()
    // Monday 04:00 EST → Tuesday 08:00 EST: 28 wall-clock hours later.
    await updateSeriesOccurrences({
      eventId: EVENT,
      startAt: '2026-01-06T13:00:00.000Z',
      endAt: '2026-01-06T14:00:00.000Z',
    })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      startMinutes: 480,
      durationMin: 60,
      weekdays: [2],
      startsAt: seriesMoved('eventSeries.startsAt', 'America/New_York', 28 * HOUR_S),
      generatedThrough: seriesMoved(
        'eventSeries.generatedThrough',
        'America/New_York',
        28 * HOUR_S,
      ),
      importOffsetMin: offsetAdded(28 * 60),
      updatedAt: SERIES_STAMP,
    })
  })

  it('writes the fields and the rule together', async () => {
    reads()
    await updateSeriesOccurrences({ ...MOVE, fields: { title: 'Gym' } })
    expect(mockUpdate).toHaveBeenCalledTimes(2)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      title: 'Gym',
      startMinutes: 300,
      durationMin: 90,
      startsAt: seriesMoved('eventSeries.startsAt', 'America/New_York', HOUR_S),
      generatedThrough: seriesMoved('eventSeries.generatedThrough', 'America/New_York', HOUR_S),
      importOffsetMin: offsetAdded(60),
      updatedAt: SERIES_STAMP,
    })
  })

  it('reports a failed batch, which moved nothing, and says so', async () => {
    reads()
    mockBatch.mockRejectedValueOnce(new Error('neon down'))
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: SERIES_EDIT_FAILED })
    // The class name only, never the error: its message can carry the title.
    expect(logger.error).toHaveBeenCalledWith(
      {
        userId: expect.any(String),
        seriesId: expect.any(String),
        errorName: 'Error',
        ruleChanged: false,
      },
      'All in series update failed',
    )
    expect(reportError).not.toHaveBeenCalled()
    // One transaction: nothing moved, so nothing to refresh.
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

// A monthly or yearly rule cannot follow a day-crossing move: the nth
// ordinal, month-length clamps and leap years make the moved rule disagree
// with the moved rows. Such a move is refused before anything is written.
describe('updateSeriesOccurrences — monthly and yearly series', () => {
  const MONTHLY_DAY = { freq: 'monthly', weekdays: null, dayOfMonth: 5 }
  const MONTHLY_NTH = { freq: 'monthly', weekdays: null, nthOrdinal: 1, nthWeekday: 1 }
  const YEARLY = { freq: 'yearly', weekdays: null, month: 1, dayOfMonth: 5 }
  // Monday 04:00 EST → Tuesday 08:00 EST.
  const NEXT_DAY = {
    eventId: EVENT,
    startAt: '2026-01-06T13:00:00.000Z',
    endAt: '2026-01-06T14:00:00.000Z',
  }
  // Monday 04:00 EST → Sunday 04:00 EST.
  const DAY_BEFORE = {
    eventId: EVENT,
    startAt: '2026-01-04T09:00:00.000Z',
    endAt: '2026-01-04T10:00:00.000Z',
  }

  it.each([
    ['a monthly day of month', MONTHLY_DAY, NEXT_DAY],
    ['a monthly nth weekday', MONTHLY_NTH, DAY_BEFORE],
    ['a yearly date', YEARLY, NEXT_DAY],
  ])('refuses to move %s to another day, writing nothing', async (_, rule, move) => {
    reads(edited(), 'America/New_York', [], rule)
    expect(await updateSeriesOccurrences({ ...move, fields: { title: 'Gym' } })).toEqual({
      error: SERIES_DAYS_ERROR,
    })
    expect(mockUpdate).not.toHaveBeenCalled()
    // Refused before the fixed probe: only the edited row and series were read.
    expect(mockSelect).toHaveBeenCalledTimes(2)
  })

  it('counts a time move past midnight as another day', async () => {
    // Monthly 23:00 EST + 2h = 01:00 the next day.
    reads(edited(), 'America/New_York', [], { ...MONTHLY_DAY, startMinutes: 23 * 60 })
    expect(
      await updateSeriesOccurrences({
        eventId: EVENT,
        startAt: '2026-01-05T11:00:00.000Z',
        endAt: '2026-01-05T12:00:00.000Z',
      }),
    ).toEqual({ error: SERIES_DAYS_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('says where to change the repeat rule instead', () => {
    expect(SERIES_DAYS_ERROR).toMatch(/monthly or yearly/)
    expect(SERIES_DAYS_ERROR).toMatch(/Events page/)
  })

  it.each([
    ['monthly', MONTHLY_NTH],
    ['yearly', YEARLY],
  ])('moves a %s series within the day, keeping its days', async (_, rule) => {
    reads(edited(), 'America/New_York', [], rule)
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ data: { count: 2 } })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      startMinutes: 300,
      durationMin: 90,
      startsAt: seriesMoved('eventSeries.startsAt', 'America/New_York', HOUR_S),
      generatedThrough: seriesMoved('eventSeries.generatedThrough', 'America/New_York', HOUR_S),
      importOffsetMin: offsetAdded(60),
      updatedAt: SERIES_STAMP,
    })
  })
})

describe('updateSeriesOccurrences — fixed', () => {
  it('refuses to move a fixed edited event nobody confirmed, without probing the rest', async () => {
    reads(edited({ fixed: true }), 'UTC', [{ id: EVENT }])
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'This event is fixed' })
    expect(mockSelect).toHaveBeenCalledTimes(2)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses, naming the series, when ANOTHER occurrence it would move is fixed', async () => {
    reads(edited(), 'UTC', [{ id: 'fixed-one' }])
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: SERIES_FIXED_ERROR })
    expect(SERIES_FIXED_ERROR).toMatch(/fixed event in this series/i)
    // The probe looks for a fixed row among exactly the target rows.
    expect(mockSelectWhere).toHaveBeenNthCalledWith(3, {
      op: 'and',
      args: [TARGETS, { op: 'eq', col: 'events.fixed', val: true }],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // #208 (owner ruling): one confirm covers the row the person edited, never
  // the series' other fixed rows. They stay exactly as stored; the rest move.
  describe('with allowFixed (a person confirmed the edited row)', () => {
    /** A fixed target other than the edited row. */
    const OTHER_FIXED = {
      op: 'and',
      args: [
        { op: 'eq', col: 'events.fixed', val: true },
        { op: 'ne', col: 'events.id', val: EVENT },
      ],
    }

    /** `stored` on the series' other fixed rows, `value` on every other target. */
    function heldOnOtherFixed(stored: unknown, value: unknown): unknown {
      return {
        op: 'sql',
        text: 'CASE WHEN ? THEN ? ELSE ? END',
        values: [OTHER_FIXED, stored, value],
      }
    }

    it('moves the edited row and the unfixed rows, never probing for fixed ones', async () => {
      reads(edited({ fixed: true }), 'UTC', [{ id: 'fixed-one' }])
      expect(await updateSeriesOccurrences({ ...MOVE, allowFixed: true })).toEqual({
        data: { count: 2 },
      })
      // No fixed probe: the two reads, then the batch's commit point.
      expect(mockSelect).toHaveBeenCalledTimes(3)
      expect(mockSelect).toHaveBeenLastCalledWith(COMMIT_POINT)
      expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, TARGETS)
    })

    it("keeps every other fixed row's start, end and reminder as stored", async () => {
      reads(edited({ fixed: true }), 'UTC')
      await updateSeriesOccurrences({ ...MOVE, allowFixed: true })
      const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect(set.startAt).toEqual(
        heldOnOtherFixed('events.startAt', keptOnDay(movedStart('UTC', HOUR_S))),
      )
      expect(set.endAt).toEqual(
        heldOnOtherFixed('events.endAt', movedEnd('UTC', HOUR_S, HOUR_S * 1.5)),
      )
      expect(set.reminderSentAt).toEqual(heldOnOtherFixed('events.reminderSentAt', null))
      expect(set).not.toHaveProperty('allDay')
      // The rule still moves, so occurrences generated later are at the new time.
      expect(mockUpdateSet.mock.calls[1]![0]).toMatchObject({ startMinutes: 300 })
    })

    it('keeps their all-day flag too', async () => {
      reads(edited({ fixed: true }), 'UTC')
      await updateSeriesOccurrences({ ...MOVE, allDay: true, allowFixed: true })
      const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect(set.allDay).toEqual(heldOnOtherFixed('events.allDay', true))
    })

    it('re-arms their reminder only where a new lead time changes theirs', async () => {
      reads(edited({ fixed: true }), 'UTC')
      const LEAD_MIN = 10
      await updateSeriesOccurrences({
        ...MOVE,
        fields: { remindMinutesBefore: LEAD_MIN },
        allowFixed: true,
      })
      const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect(set.reminderSentAt).toEqual(heldOnOtherFixed(rearmedIfChanged(LEAD_MIN), null))
      expect(set.remindMinutesBefore).toBe(LEAD_MIN)
    })

    it('keeps their end on a resize that leaves every start alone', async () => {
      reads(edited({ fixed: true }), 'UTC')
      await updateSeriesOccurrences({ ...MOVE, startAt: STORED_START, allowFixed: true })
      const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect(set).not.toHaveProperty('startAt')
      expect(set.endAt).toEqual(heldOnOtherFixed('events.endAt', resizedEnd('UTC', HOUR_S * 2.5)))
    })

    // #208 follow-up ruling: a series that is itself fixed moves as a whole
    // once confirmed; the hold is for rows fixed one by one in a series that is not.
    it('moves every row of a fixed series, holding none back', async () => {
      reads(edited({ fixed: true }), 'UTC', [], { fixed: true })
      await updateSeriesOccurrences({ ...MOVE, allowFixed: true })
      const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect(set.startAt).toEqual(keptOnDay(movedStart('UTC', HOUR_S)))
      expect(set.endAt).toEqual(movedEnd('UTC', HOUR_S, HOUR_S * 1.5))
      expect(set.reminderSentAt).toBeNull()
      expect(mockUpdateSet.mock.calls[1]![0]).toMatchObject({ startMinutes: 300 })
    })

    it('reads whether the series itself is fixed', async () => {
      reads(edited({ fixed: true }), 'UTC')
      await updateSeriesOccurrences({ ...MOVE, allowFixed: true })
      expect(mockSelect).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ fixed: 'eventSeries.fixed' }),
      )
    })

    it('moves them all when the same call un-fixes them', async () => {
      reads(edited({ fixed: true }), 'UTC')
      await updateSeriesOccurrences({ ...MOVE, fields: { fixed: false }, allowFixed: true })
      const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect(set.startAt).toEqual(keptOnDay(movedStart('UTC', HOUR_S)))
      expect(set.reminderSentAt).toBeNull()
    })
  })

  it('holds no row back without allowFixed: the probe already refused a fixed one', async () => {
    reads(edited(), 'UTC')
    await updateSeriesOccurrences(MOVE)
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(set.startAt).toEqual(keptOnDay(movedStart('UTC', HOUR_S)))
  })

  it('moves fixed rows when the same call un-fixes them', async () => {
    reads(edited(), 'UTC', [{ id: 'fixed-one' }])
    const result = await updateSeriesOccurrences({ ...MOVE, fields: { fixed: false } })
    expect(result).toEqual({ data: { count: 2 } })
    expect(mockUpdateSet.mock.calls[0]![0]).toMatchObject({ fixed: false })
    expect(mockSelect).toHaveBeenCalledTimes(3)
    expect(mockSelect).toHaveBeenLastCalledWith(COMMIT_POINT)
  })

  it('lets a non-time edit through on fixed rows, as updateEvent does', async () => {
    reads(edited(), 'UTC', [{ id: 'fixed-one' }])
    const result = await updateSeriesOccurrences({ eventId: EVENT, fields: { title: 'Gym' } })
    expect(result).toEqual({ data: { count: 2 } })
    expect(mockSelect).toHaveBeenCalledTimes(3)
    expect(mockSelect).toHaveBeenLastCalledWith(COMMIT_POINT)
  })
})

describe('updateSeriesOccurrences — fields', () => {
  // Going private, unlike the shares this series never had on, also reaches the
  // other rows and the events added to the series, whose records it marks.
  it.each([
    [{ visibility: 'private' }, 8],
    [{ locationVisible: false }, 4],
    [{ descriptionVisible: false }, 4],
  ])(
    'marks that the series’ sharing was set, last in the write’s batch: %o',
    async (fields, sent) => {
      reads()

      expect(await updateSeriesOccurrences({ eventId: EVENT, fields })).toHaveProperty('data')

      expect(mockBatch).toHaveBeenCalledTimes(1)
      const statements = mockBatch.mock.calls[0]![0]
      expect(statements).toHaveLength(sent)
      expect(statements.at(-1)).toEqual({ op: 'mark', userId: 'user-123', seriesId: SERIES })
    },
  )

  it('marks no sharing when none is sent', async () => {
    reads()

    await updateSeriesOccurrences({ eventId: EVENT, fields: { title: 'Gym' } })

    expect(sharingSetMark).not.toHaveBeenCalled()
  })

  it('writes the fields to the target rows and to the series row, both user-scoped', async () => {
    reads(edited(), 'America/New_York', [], { locationVisible: false })
    const fields = {
      title: 'Gym',
      color: null,
      location: 'Hall',
      description: null,
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: false,
      fixed: true,
      details: [{ id: 'n1', kind: 'note', text: 'Bring water', shared: false }],
    }
    const input = { eventId: EVENT, fields, upcomingSharing: 'share' }
    const result = await updateSeriesOccurrences(input)
    expect(result).toEqual({ data: { count: 2 } })

    // The last three are the stricter level's, onto the series' other rows, the
    // rows left on the series merged into it and the events added to it.
    expect(mockUpdate).toHaveBeenCalledTimes(5)
    expect(mockUpdate).toHaveBeenNthCalledWith(1, expect.objectContaining({ _: 'events' }))
    // The session's plan was not touched (it has none, and none is sent): the edited
    // row takes the list as sent, every other row and the series take it around
    // their own plan (tests/integration/series-edit-keeps-plan.pg.test.ts).
    const sentList = { op: 'sql', text: '?::jsonb', values: [JSON.stringify(fields.details)] }
    const aroundOwnPlan = (column: string): unknown =>
      expect.objectContaining({
        op: 'sql',
        text: expect.stringContaining('jsonb_path_query_first(?'),
        values: expect.arrayContaining([column, sentList]),
      })
    // Every part is worked out row by row: one set by hand keeps its own.
    const unlessByHand = (sent: unknown): unknown => ({
      op: 'sql',
      text: 'case when ? then ? else ? end',
      values: [expect.anything(), expect.anything(), sent],
    })
    const asBoolean = (value: boolean): unknown =>
      unlessByHand({ op: 'sql', text: '?::boolean', values: [value] })
    const list = {
      op: 'sql',
      text: 'CASE WHEN ? THEN ? ELSE ? END',
      values: [expect.anything(), sentList, aroundOwnPlan('events.details')],
    }
    expect(mockUpdateSet).toHaveBeenNthCalledWith(1, {
      ...fields,
      visibility: unlessByHand(expect.objectContaining({ op: 'sql', text: '?::text' })),
      locationVisible: asBoolean(true),
      descriptionVisible: asBoolean(false),
      details: unlessByHand({ op: 'sql', text: '?', values: [list] }),
      updatedAt: NOW,
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, TARGETS)
    // The series' fill fields follow, so occurrences generated later match.
    expect(mockUpdate).toHaveBeenNthCalledWith(2, expect.objectContaining({ _: 'eventSeries' }))
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      ...fields,
      details: aroundOwnPlan('eventSeries.details'),
      updatedAt: SERIES_STAMP,
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        {
          op: 'and',
          args: [
            { op: 'eq', col: 'eventSeries.id', val: SERIES },
            { op: 'eq', col: 'eventSeries.userId', val: 'user-123' },
          ],
        },
        // And only while its level is no stricter than the one sent, and its
        // location is off as read, since the save switches that on.
        {
          op: 'and',
          args: [
            ruleAsRead('America/New_York'),
            {
              op: 'and',
              args: [
                {
                  op: 'or',
                  args: [
                    { op: 'eq', col: 'eventSeries.visibility', val: 'public' },
                    { op: 'eq', col: 'eventSeries.visibility', val: 'friends' },
                  ],
                },
              ],
            },
            { op: 'eq', col: 'eventSeries.locationVisible', val: false },
          ],
        },
      ],
    })
  })

  // #509: like a series' reminder-only save (#490), a lead-time edit re-arms
  // only the targets whose lead time changes; one already on it keeps its stamp.
  it.each([
    ['a number', 10],
    ['off (null)', null],
  ])('re-arms only the targets whose lead time changes, to %s', async (_, lead: number | null) => {
    reads()
    await updateSeriesOccurrences({ eventId: EVENT, fields: { remindMinutesBefore: lead } })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(1, {
      remindMinutesBefore: lead,
      reminderSentAt: rearmedIfChanged(lead),
      updatedAt: NOW,
    })
    const rearm = mockUpdateSet.mock.calls[0]![0].reminderSentAt as { text: string }
    expect(rearm.text).toMatch(/case when \? is distinct from \? then null else \? end/)
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      remindMinutesBefore: lead,
      updatedAt: SERIES_STAMP,
    })
  })

  it('re-arms every target when the same edit moves the start', async () => {
    reads()
    await updateSeriesOccurrences({ ...MOVE, fields: { remindMinutesBefore: 10 } })
    // A moved start re-arms each reminder whatever its lead time.
    expect(mockUpdateSet.mock.calls[0]![0]).toMatchObject({
      remindMinutesBefore: 10,
      reminderSentAt: null,
    })
  })

  it('keeps the stamps of a resize that changes the lead time only where it changes', async () => {
    reads()
    await updateSeriesOccurrences({
      ...MOVE,
      startAt: STORED_START,
      fields: { remindMinutesBefore: 30 },
    })
    expect(mockUpdateSet.mock.calls[0]![0]).toMatchObject({
      reminderSentAt: rearmedIfChanged(30),
    })
  })
})

// #616: "All in series" from a calendar occurrence with a time typed in a
// spring-forward gap. No instant reads the typed wall clock, so the client
// sends the typed slot with the instants generation puts it at, and the move
// runs from the rule's wall clock to the typed one on every row, the edited
// one included, so the rule stores the slot as typed.
describe('updateSeriesOccurrences — a slot typed in a spring-forward gap (#616)', () => {
  const NY = 'America/New_York'
  const NUUK = 'America/Nuuk'
  const MIN_S = 60

  async function editSlot(
    zone: string,
    stored: readonly [string, string],
    rule: Readonly<Record<string, unknown>>,
    sent: Readonly<Record<string, unknown>>,
  ): Promise<{ set: Record<string, unknown>; series: Record<string, unknown> }> {
    reads(edited({ startAt: new Date(stored[0]), endAt: new Date(stored[1]) }), zone, [], rule)
    expect(await updateSeriesOccurrences({ eventId: EVENT, allDay: false, ...sent })).toEqual({
      data: { count: 2 },
    })
    return {
      set: mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>,
      series: mockUpdateSet.mock.calls[1]![0] as Record<string, unknown>,
    }
  }

  /** A row's start: the rule's wall clock on its day plus the shift, on every row. */
  function slotStart(zone: string, shift: number, ruleMinutes: number): unknown {
    return generationAt(ruleWall('events.startAt', zone, ruleMinutes), zone, shift)
  }

  /** A row's end: the typed length after its new start, measured as generation measures it. */
  function slotEnd(zone: string, shift: number, length: number, ruleMinutes: number): unknown {
    const asked = expect.objectContaining({
      op: 'sql',
      values: [ruleWall('events.startAt', zone, ruleMinutes), shift],
    })
    return generationEndAt(asked, slotStart(zone, shift, ruleMinutes), zone, length)
  }

  it('moves a 09:00 rule to New York 02:30 for 30 minutes, as typed', async () => {
    // Sunday 2026-03-08 09:00–10:00 EDT; 02:30 typed stands at 03:00 EDT (07:00Z).
    const shift = -6.5 * HOUR_S
    const { set, series } = await editSlot(
      NY,
      ['2026-03-08T13:00:00.000Z', '2026-03-08T14:00:00.000Z'],
      { weekdays: [0], startMinutes: 540 },
      {
        startAt: '2026-03-08T07:00:00.000Z',
        endAt: '2026-03-08T07:30:00.000Z',
        wallClockSlot: { startMinutes: 150, durationMin: 30 },
      },
    )
    expect(set.startAt).toEqual(slotStart(NY, shift, 540))
    expect(set.endAt).toEqual(slotEnd(NY, shift, 30 * MIN_S, 540))
    expect(set.reminderSentAt).toBeNull()
    expect(series).toEqual({
      startMinutes: 150,
      durationMin: 30,
      startsAt: generationAt(ruleWall('eventSeries.startsAt', NY, 540), NY, shift),
      generatedThrough: generationAt(ruleWall('eventSeries.generatedThrough', NY, 540), NY, shift),
      importOffsetMin: offsetAdded(-390),
      updatedAt: SERIES_STAMP,
    })
  })

  it('moves a 13:15 rule to Nuuk 23:15, in a gap that ends the day', async () => {
    // Saturday 2026-03-28 13:15 (UTC-2); 23:15 typed stands at 22:15 (Sunday
    // 00:15Z), its end at the gap's end, Sunday 00:00 (UTC-1, 01:00Z).
    const shift = 10 * HOUR_S
    const { set, series } = await editSlot(
      NUUK,
      ['2026-03-28T15:15:00.000Z', '2026-03-28T16:15:00.000Z'],
      { weekdays: [6], startMinutes: 795 },
      {
        startAt: '2026-03-29T00:15:00.000Z',
        endAt: '2026-03-29T01:00:00.000Z',
        wallClockSlot: { startMinutes: 1395, durationMin: 30 },
      },
    )
    expect(set.startAt).toEqual(slotStart(NUUK, shift, 795))
    expect(set.endAt).toEqual(slotEnd(NUUK, shift, 30 * MIN_S, 795))
    expect(series).toMatchObject({ startMinutes: 1395, durationMin: 30 })
    expect(series).not.toHaveProperty('weekdays')
  })

  it("moves a skipped rule's row from the rule's time, though its instant does not change", async () => {
    // A 02:30 rule's change-day row stands at 03:00 EDT; 02:45 typed stands there too.
    const { set, series } = await editSlot(
      NY,
      ['2026-03-08T07:00:00.000Z', '2026-03-08T08:00:00.000Z'],
      { weekdays: [0], startMinutes: 150 },
      {
        startAt: '2026-03-08T07:00:00.000Z',
        endAt: '2026-03-08T07:30:00.000Z',
        wallClockSlot: { startMinutes: 165, durationMin: 30 },
      },
    )
    expect(set.startAt).toEqual(keptOnDay(slotStart(NY, 15 * MIN_S, 150)))
    expect(series).toMatchObject({ startMinutes: 165, durationMin: 30 })
  })

  it("resizes every row from the rule's time when the typed start is the rule's", async () => {
    // 02:30–03:00 typed on a 02:30 rule's hour-long change-day row.
    const { set, series } = await editSlot(
      NY,
      ['2026-03-08T07:00:00.000Z', '2026-03-08T08:00:00.000Z'],
      { weekdays: [0], startMinutes: 150 },
      {
        startAt: '2026-03-08T07:00:00.000Z',
        endAt: '2026-03-08T07:30:00.000Z',
        wallClockSlot: { startMinutes: 150, durationMin: 30 },
      },
    )
    expect(set).not.toHaveProperty('startAt')
    expect(set.endAt).toEqual(
      endAfter(
        'events.startAt',
        generationEndAt(ruleWall('events.startAt', NY, 150), 'events.startAt', NY, 30 * MIN_S),
        30 * MIN_S,
      ),
    )
    expect(series).toEqual({ startMinutes: 150, durationMin: 30, updatedAt: SERIES_STAMP })
  })

  it("moves by the instants when the slot is not where the series' zone generates it", async () => {
    // Monday 05:00 EST is not where New York generates 02:30 that day.
    reads()
    await updateSeriesOccurrences({
      ...MOVE,
      allDay: false,
      wallClockSlot: { startMinutes: 150, durationMin: 30 },
    })
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(set.startAt).toEqual(keptOnDay(movedStart(NY, HOUR_S)))
    expect(set.endAt).toEqual(movedEnd(NY, HOUR_S, HOUR_S * 1.5))
    expect(mockUpdateSet.mock.calls[1]![0]).toMatchObject({ startMinutes: 300, durationMin: 90 })
  })

  it('refuses a slot without a timed edit said outright, or out of range, before reading', async () => {
    const slot = { startMinutes: 150, durationMin: 30 }
    const timed = { ...MOVE, allDay: false }
    for (const input of [
      { eventId: EVENT, wallClockSlot: slot, fields: { title: 'Run' } },
      { ...MOVE, allDay: true, wallClockSlot: slot },
      { ...MOVE, wallClockSlot: slot },
      { ...timed, wallClockSlot: { startMinutes: 150, durationMin: 0 } },
      { ...timed, wallClockSlot: { startMinutes: 1440, durationMin: 30 } },
      { ...timed, wallClockSlot: { startMinutes: 150 } },
      { ...timed, wallClockSlot: { ...slot, timeZone: NY } },
    ]) {
      const result = await updateSeriesOccurrences(input)
      expect(result, JSON.stringify(input)).toHaveProperty('error')
      expect((result as { error: unknown }).error).not.toBe('Not found')
    }
    expect(mockSelect).not.toHaveBeenCalled()
  })
})
