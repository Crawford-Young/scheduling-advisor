import { describe, it, expect, vi, beforeEach } from 'vitest'

// The userId-parameter core (cybond-specs#37): identity is the caller's
// argument, never a session read, and every statement is scoped to it. The
// full create/update/delete behaviour is pinned through the action wrappers in
// src/server/actions/events.test.ts; these cases pin the core's own contract.

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() => vi.fn())
const mockInsert = vi.hoisted(() => vi.fn())

const mockSelectLimit = vi.hoisted(() => vi.fn())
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

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({
  resolveSharingFor: vi.fn(async () => ({
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
  })),
}))

vi.mock('@/db', () => ({
  db: { insert: mockInsert, select: mockSelect, update: mockUpdate, delete: mockDelete },
}))

vi.mock('@/server/event-moves', () => ({
  everyRowWritable: vi.fn((rows: unknown) => ({ op: 'every row writable', rows })),
}))
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: 'series stamp' }))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
  events: { id: 'events.id', userId: 'events.userId', fixed: 'events.fixed' },
  goals: {
    table: 'goals',
    doneEventId: 'goals.doneEventId',
    userId: 'goals.userId',
    archivedAt: 'goals.archivedAt',
  },
}))

vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  // A tagged template, read back as its fixed text with a mark per value.
  sql: vi.fn((strings: readonly string[], ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))

import { logger } from '@/lib/logger'
import {
  FIXED_EVENT_ERROR,
  GOAL_DONE_EVENT_ERROR,
  createEventFor,
  deleteEventFor,
  updateEventFor,
} from '@/server/core/events'
import { DETAILS_FULL, NOT_FOUND, PLAN_CHANGED } from '@/lib/refusals'
import { TIME_CHANGED_ELSEWHERE } from '@/lib/time-changed'
import { sql } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { resolveSharingFor } from '@/server/sharing-defaults'

const USER_B = 'user-b'
const EVENT_ID = '550e8400-e29b-41d4-a716-446655440000'

/** The `and(eq(id), eq(userId))` predicate every single-row statement binds. */
const OWNED_BY_B = {
  op: 'and',
  args: [
    { op: 'eq', col: 'events.id', val: EVENT_ID },
    { op: 'eq', col: 'events.userId', val: USER_B },
  ],
}

/** The same row, and only while it is not fixed: what `unlessFixed` binds. */
const OWNED_BY_B_AND_NOT_FIXED = {
  op: 'and',
  args: [OWNED_BY_B, { op: 'eq', col: 'events.fixed', val: false }],
}

/** "No active goal of this user's names the row as its done event": the TTL sweep's rule, bound to the owner (#279). */
const NOT_A_GOALS_DONE_EVENT = {
  op: 'sql',
  text: 'NOT EXISTS (SELECT 1 FROM ? WHERE ? = ? AND ? = ? AND ? IS NULL)',
  values: [
    {
      table: 'goals',
      doneEventId: 'goals.doneEventId',
      userId: 'goals.userId',
      archivedAt: 'goals.archivedAt',
    },
    'goals.doneEventId',
    'events.id',
    'goals.userId',
    USER_B,
    'goals.archivedAt',
  ],
}

/** What `unlessFixed` binds on a DELETE: not fixed, and not a goal's done event. */
const DELETABLE_UNATTENDED_BY_B = {
  op: 'and',
  args: [OWNED_BY_B_AND_NOT_FIXED, NOT_A_GOALS_DONE_EVENT],
}

function storedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    userId: USER_B,
    title: 'Run',
    description: null,
    location: null,
    startAt: new Date('2026-01-05T18:00:00.000Z'),
    endAt: new Date('2026-01-05T19:00:00.000Z'),
    allDay: false,
    color: null,
    fixed: false,
    remindMinutesBefore: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mockInsertValues.mockReturnValue({
    returning: mockInsertReturning,
    onConflictDoNothing: () => ({ returning: mockInsertReturning }),
  })
  mockInsert.mockReturnValue({ values: mockInsertValues })
  mockSelectWhere.mockReturnValue({ limit: mockSelectLimit })
  mockSelectFrom.mockReturnValue({ where: mockSelectWhere })
  mockSelect.mockReturnValue({ from: mockSelectFrom })
  mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
  mockDeleteWhere.mockReturnValue({ returning: mockDeleteReturning })
  mockDelete.mockReturnValue({ where: mockDeleteWhere })
})

describe('createEventFor', () => {
  it('inserts under the given userId without reading a session or a rate limit', async () => {
    const row = storedRow()
    mockInsertReturning.mockResolvedValueOnce([row])

    const result = await createEventFor(USER_B, { title: 'Run' })

    expect(result).toEqual({ data: row })
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_B }))
    expect(resolveSharingFor).toHaveBeenCalledWith(USER_B, expect.anything())
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('validates the input itself: an invalid payload writes nothing', async () => {
    const result = await createEventFor(USER_B, { title: '' })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('reports an insert that returned no row', async () => {
    mockInsertReturning.mockResolvedValueOnce([])

    expect(await createEventFor(USER_B, { title: 'Run' })).toEqual({ error: 'Insert failed' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('answers a repeat under one id with the event the first one made', async () => {
    const row = storedRow({ title: 'Run' })
    mockInsertReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([row])

    expect(await createEventFor(USER_B, { id: EVENT_ID, title: 'Run' })).toEqual({ data: row })
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ id: EVENT_ID }))
    expect(mockSelectWhere).toHaveBeenCalledWith(OWNED_BY_B)
    expect(logger.info).toHaveBeenLastCalledWith(
      { userId: USER_B, eventId: EVENT_ID },
      'Event create repeated',
    )
  })

  it('refuses an id that is taken by an event the user does not own', async () => {
    mockInsertReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([])

    expect(await createEventFor(USER_B, { id: EVENT_ID, title: 'Run' })).toEqual({
      error: 'Insert failed',
    })
  })
})

describe('updateEventFor', () => {
  it('reads and writes only the given user’s row', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    const updated = storedRow({ title: 'Long run' })
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateEventFor(USER_B, { id: EVENT_ID, title: 'Long run' })

    expect(result).toEqual({ data: updated })
    expect(mockSelectWhere).toHaveBeenCalledWith(OWNED_BY_B)
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_BY_B)
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('writes only the fields it is sent', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([storedRow()])

    await updateEventFor(USER_B, { id: EVENT_ID, title: 'Long run' })

    expect(mockUpdateSet).toHaveBeenCalledExactlyOnceWith({
      title: 'Long run',
      updatedAt: expect.any(Date),
    })
  })

  it('answers Not found for an id the user does not own, and writes nothing', async () => {
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await updateEventFor(USER_B, { id: EVENT_ID, title: 'Mine now' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses to move a fixed event unless the same call un-fixes it', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ fixed: true })])

    const result = await updateEventFor(USER_B, {
      id: EVENT_ID,
      startAt: '2026-01-05T20:00:00.000Z',
      endAt: '2026-01-05T21:00:00.000Z',
    })

    expect(result).toEqual({ error: 'This event is fixed' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  describe('with the time the form saw', () => {
    const SEEN = {
      startAt: '2026-01-05T18:00:00.000Z',
      endAt: '2026-01-05T19:00:00.000Z',
      allDay: false,
    }
    const LONGER = { ...SEEN, endAt: '2026-01-05T20:00:00.000Z' }

    it('saves over that same time, and never writes it', async () => {
      mockSelectLimit.mockResolvedValueOnce([storedRow()])
      mockUpdateReturning.mockResolvedValueOnce([storedRow()])

      const result = await updateEventFor(USER_B, { id: EVENT_ID, ...LONGER, timeSeen: SEEN })

      expect(result).toEqual({ data: storedRow() })
      const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect(written.endAt).toEqual(new Date(LONGER.endAt))
      expect('timeSeen' in written).toBe(false)
    })

    it.each([
      ['start', { startAt: new Date('2026-01-05T17:00:00.000Z') }],
      ['end', { endAt: new Date('2026-01-05T19:30:00.000Z') }],
      ['All day', { allDay: true }],
    ])('writes nothing and names the stored time when its %s is another', async (_part, stored) => {
      // Fixed too: the time comes first, so the form can work its edit out again.
      const row = storedRow({ ...stored, fixed: true })
      mockSelectLimit.mockResolvedValueOnce([row])

      const result = await updateEventFor(USER_B, { id: EVENT_ID, ...LONGER, timeSeen: SEEN })

      expect(result).toEqual({
        error: TIME_CHANGED_ELSEWHERE,
        current: {
          startAt: (row.startAt as Date).toISOString(),
          endAt: (row.endAt as Date).toISOString(),
          allDay: row.allDay,
        },
      })
      expect(mockUpdate).not.toHaveBeenCalled()
    })
  })

  // #423: a title stored past MAX_TITLE_LENGTH before the cap (a long series
  // title filled into its occurrences) must not block an edit that leaves it alone.
  const LEGACY_TITLE = 'x'.repeat(250)

  it('saves a move of an event whose stored title is past the cap, and keeps that title', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ title: LEGACY_TITLE })])
    const moved = storedRow({
      title: LEGACY_TITLE,
      startAt: new Date('2026-01-05T20:00:00.000Z'),
      endAt: new Date('2026-01-05T21:00:00.000Z'),
    })
    mockUpdateReturning.mockResolvedValueOnce([moved])

    const result = await updateEventFor(USER_B, {
      id: EVENT_ID,
      startAt: '2026-01-05T20:00:00.000Z',
      endAt: '2026-01-05T21:00:00.000Z',
    })

    expect(result).toEqual({ data: moved })
    const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect('title' in written).toBe(false)
    expect(written.startAt).toEqual(new Date('2026-01-05T20:00:00.000Z'))
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_BY_B)
  })

  it('still refuses a sent title past the cap, on a row stored past it too', async () => {
    mockSelectLimit.mockResolvedValue([storedRow({ title: LEGACY_TITLE })])

    for (const title of ['y'.repeat(201), LEGACY_TITLE]) {
      const result = await updateEventFor(USER_B, { id: EVENT_ID, title })
      expect(result).toHaveProperty('error.fieldErrors.title')
    }
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('still refuses to move a fixed event whose stored title is past the cap', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ title: LEGACY_TITLE, fixed: true })])

    const result = await updateEventFor(USER_B, {
      id: EVENT_ID,
      startAt: '2026-01-05T20:00:00.000Z',
      endAt: '2026-01-05T21:00:00.000Z',
    })

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('merges over the stored row and re-validates before writing', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])

    // An endAt-only edit that would invert the stored start.
    const result = await updateEventFor(USER_B, { id: EVENT_ID, endAt: '2026-01-05T17:00:00.000Z' })

    expect(result).toHaveProperty('error')
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('updateEventFor with unlessFixed', () => {
  it('puts the fixed condition in the UPDATE’s own WHERE', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    const updated = storedRow({ title: 'Long run' })
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, title: 'Long run' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ data: updated })
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_BY_B_AND_NOT_FIXED)
  })

  it('refuses a change that is not a move when the row was fixed after it was read', async () => {
    // Read as not fixed, fixed in the app before the UPDATE ran: nothing is written.
    mockSelectLimit.mockResolvedValueOnce([storedRow()]).mockResolvedValueOnce([{ id: EVENT_ID }])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, title: 'Long run' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(mockSelectWhere).toHaveBeenLastCalledWith(OWNED_BY_B)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('answers Not found when the row went before the UPDATE ran', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()]).mockResolvedValueOnce([])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, title: 'Long run' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: 'Not found' })
  })

  it('is not lifted by fixed: false beside a move, which the app’s own guard allows', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([storedRow({ fixed: true })])
      .mockResolvedValueOnce([{ id: EVENT_ID }])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, fixed: false, startAt: '2026-01-05T17:00:00.000Z' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_BY_B_AND_NOT_FIXED)
  })

  it('without it, a fixed row’s title still changes and no second read is made', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ fixed: true })])
    const updated = storedRow({ fixed: true, title: 'Long run' })
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateEventFor(USER_B, { id: EVENT_ID, title: 'Long run' })

    expect(result).toEqual({ data: updated })
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_BY_B)
    expect(mockSelect).toHaveBeenCalledTimes(1)
  })

  it('without it, an UPDATE that matched nothing answers Not found with no second read', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateEventFor(USER_B, { id: EVENT_ID, title: 'Long run' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockSelect).toHaveBeenCalledTimes(1)
  })
})

// The Google import stores a timed event Google gave no later end with
// `endAt` equal to `startAt`, a pair createEventSchema refuses.
describe('updateEventFor on a row that ends when it starts', () => {
  const NOON = '2026-01-05T12:00:00.000Z'
  const ONE = '2026-01-05T13:00:00.000Z'
  const ELEVEN = '2026-01-05T11:00:00.000Z'
  const END_NOT_AFTER_START = {
    error: { formErrors: [], fieldErrors: { endAt: ['endAt must be after startAt'] } },
  }

  function storeZeroLength(): void {
    mockSelectLimit.mockResolvedValueOnce([
      storedRow({ startAt: new Date(NOON), endAt: new Date(NOON) }),
    ])
    mockUpdateReturning.mockResolvedValueOnce([storedRow()])
  }

  it.each([
    ['a title', { title: 'Long run' }],
    ['details', { details: [] }],
    [
      'a title, with its own times resent as the dialog does',
      {
        title: 'Long run',
        startAt: NOON,
        endAt: '2026-01-05T12:00:00Z',
        allDay: false,
      },
    ],
  ])('saves %s', async (_label, fields) => {
    storeZeroLength()

    const result = await updateEventFor(USER_B, { id: EVENT_ID, ...fields })

    expect(result).toEqual({ data: storedRow() })
    expect(mockUpdateSet).toHaveBeenCalledTimes(1)
  })

  it('takes new times that are a valid pair', async () => {
    storeZeroLength()

    expect(await updateEventFor(USER_B, { id: EVENT_ID, endAt: ONE })).toEqual({
      data: storedRow(),
    })
  })

  it.each([
    ['an end before the start', { endAt: ELEVEN }],
    ['a start after the end', { startAt: ONE }],
    ['another pair with no length', { startAt: ONE, endAt: ONE }],
  ])('refuses %s', async (_label, fields) => {
    storeZeroLength()

    expect(await updateEventFor(USER_B, { id: EVENT_ID, ...fields })).toEqual(END_NOT_AFTER_START)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('still refuses an end alone that inverts a valid row', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])

    expect(await updateEventFor(USER_B, { id: EVENT_ID, endAt: NOON })).toEqual(END_NOT_AFTER_START)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('still holds the merged row to every other rule', async () => {
    mockSelectLimit.mockResolvedValueOnce([
      storedRow({ startAt: new Date(NOON), endAt: new Date(NOON), color: 'x'.repeat(33) }),
    ])

    expect(await updateEventFor(USER_B, { id: EVENT_ID, title: 'Long run' })).toEqual({
      error: { formErrors: [], fieldErrors: { color: [expect.any(String)] } },
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('updateEventFor with ifDetails and unlessFixed', () => {
  it.each([
    ['was fixed', true, FIXED_EVENT_ERROR],
    ['holds other details', false, PLAN_CHANGED],
  ])('says why nothing was written when the row %s', async (_label, fixed, error) => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()]).mockResolvedValueOnce([{ fixed }])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, details: [] },
      { unlessFixed: true, ifDetails: [] },
    )

    expect(result).toEqual({ error })
  })
})

describe('updateEventFor with the list a form opened with', () => {
  const note = (id: string, text: string): Record<string, unknown> => ({
    id,
    kind: 'note',
    text,
    shared: false,
  })
  const save = {
    id: EVENT_ID,
    details: [note('y', 'mine')],
    detailsBase: { opened: ['y'], edited: ['y'] },
  }
  const written = (at: number): unknown => mockUpdateSet.mock.calls[at]![0].details

  it('works the list out again when it moved as it was writing', async () => {
    const before = storedRow({ details: null })
    const after = storedRow({ details: [note('z', 'theirs')] })
    mockSelectLimit
      .mockResolvedValueOnce([before])
      .mockResolvedValueOnce([{ details: after.details }])
      .mockResolvedValueOnce([after])
    mockUpdateReturning.mockResolvedValueOnce([]).mockResolvedValueOnce([after])

    const result = await updateEventFor(USER_B, save)

    expect(result).toEqual({ data: after })
    expect(written(0)).toEqual([note('y', 'mine')])
    expect(written(1)).toEqual([note('y', 'mine'), note('z', 'theirs')])
  })

  it.each([
    ['is gone', []],
    ['holds the same list', [{ details: null }]],
  ])('does not try again when the row %s', async (_label, rows) => {
    mockSelectLimit
      .mockResolvedValueOnce([storedRow({ details: null })])
      .mockResolvedValueOnce(rows)
    mockUpdateReturning.mockResolvedValueOnce([])

    expect(await updateEventFor(USER_B, save)).toEqual({ error: NOT_FOUND })
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('writes nothing when the two lists do not fit together', async () => {
    const theirs = Array.from({ length: 20 }, (_, at) => note(`t${at}`, 'theirs'))
    mockSelectLimit.mockResolvedValueOnce([storedRow({ details: theirs })])

    expect(await updateEventFor(USER_B, save)).toEqual({ error: DETAILS_FULL })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('updateEventFor with confirmedFixed', () => {
  const SEEN = {
    startAt: '2026-01-05T18:00:00.000Z',
    endAt: '2026-01-05T19:00:00.000Z',
    allDay: false,
  }
  const EARLIER = { startAt: '2026-01-05T17:00:00.000Z', endAt: '2026-01-05T18:00:00.000Z' }
  const held = (allowFixed: boolean): object => ({
    op: 'and',
    args: [
      allowFixed ? OWNED_BY_B : OWNED_BY_B_AND_NOT_FIXED,
      {
        op: 'every row writable',
        rows: {
          userId: USER_B,
          ids: [EVENT_ID],
          allowFixed,
          seen: [{ id: EVENT_ID, time: SEEN }],
        },
      },
    ],
  })

  it('moves a fixed event the person confirmed, held to the time they saw', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ fixed: true })])
    const updated = storedRow({ fixed: true })
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, ...EARLIER, timeSeen: SEEN },
      { confirmedFixed: true },
    )

    expect(result).toEqual({ data: updated })
    expect(mockUpdateWhere).toHaveBeenCalledWith(held(true))
  })

  it('refuses any change of a fixed event that was not confirmed, before it writes', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ fixed: true })])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, title: 'Long run', timeSeen: SEEN },
      { confirmedFixed: false },
    )

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['fixed', { fixed: true }, FIXED_EVENT_ERROR],
    ['moved', { fixed: false }, TIME_CHANGED_ELSEWHERE],
  ])('says the row was %s after it was read, and writes nothing', async (_, row, error) => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()]).mockResolvedValueOnce([row])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, ...EARLIER, timeSeen: SEEN },
      { confirmedFixed: false },
    )

    expect(result).toEqual({ error })
    expect(mockUpdateWhere).toHaveBeenCalledWith(held(false))
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('holds the fixed rule alone when no time was sent as seen', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([storedRow()])

    await updateEventFor(USER_B, { id: EVENT_ID, title: 'Run' }, { confirmedFixed: false })

    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        OWNED_BY_B_AND_NOT_FIXED,
        {
          op: 'every row writable',
          rows: { userId: USER_B, ids: [EVENT_ID], allowFixed: false, seen: [] },
        },
      ],
    })
  })
})

describe('updateEventFor with confirmedFixed beside another option', () => {
  const PLAN = [{ id: 'b1', kind: 'text', text: 'Easy' }]

  it.each([
    ['unlessFixed', { unlessFixed: true }, { fixed: true }, FIXED_EVENT_ERROR],
    ['ifDetails', { ifDetails: PLAN }, { fixed: false }, PLAN_CHANGED],
  ])('keeps the condition of %s in the write', async (_, option, row, error) => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()]).mockResolvedValueOnce([row])
    mockUpdateReturning.mockResolvedValueOnce([])
    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, title: 'Run' },
      { confirmedFixed: true, ...option },
    )
    expect(result).toEqual({ error })
    const where = JSON.stringify(mockUpdateWhere.mock.calls[0]![0])
    expect(where).toContain('every row writable')
    expect(where).toContain(
      'unlessFixed' in option ? JSON.stringify(OWNED_BY_B_AND_NOT_FIXED) : '::jsonb',
    )
  })
})

describe('deleteEventFor with confirmedFixed', () => {
  it('holds an unconfirmed delete to a row that is not fixed, and to no goal rule', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ fixed: true }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { confirmedFixed: false })

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(mockDeleteWhere).toHaveBeenCalledWith(OWNED_BY_B_AND_NOT_FIXED)
  })

  it('deletes a fixed event the person confirmed', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { confirmedFixed: true })

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenCalledWith(OWNED_BY_B)
  })

  it('answers the fixed refusal for a row unfixed again since the DELETE ran', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ fixed: false }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { confirmedFixed: false })

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
  })
})

describe('deleteEventFor with unlessFixed', () => {
  it('takes no `ifDetails`: a delete has no answer for it', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

    // @ts-expect-error -- only an update can carry the condition
    await deleteEventFor(USER_B, { id: EVENT_ID }, { ifDetails: [] })

    expect(mockDeleteWhere).toHaveBeenCalledWith(OWNED_BY_B)
  })

  it('puts the fixed condition and the goal condition in the DELETE’s own WHERE', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { unlessFixed: true })

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
    expect(mockDeleteWhere).toHaveBeenCalledWith(DELETABLE_UNATTENDED_BY_B)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('reports the fixed refusal when the row is still there and fixed: nothing went', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ fixed: true }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { unlessFixed: true })

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(mockSelectWhere).toHaveBeenCalledWith(OWNED_BY_B)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('reports the goal refusal when the row is still there and not fixed: a goal names it', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ fixed: false }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { unlessFixed: true })

    expect(result).toEqual({ error: GOAL_DONE_EVENT_ERROR })
    expect(GOAL_DONE_EVENT_ERROR).toBe('This event marks a goal as done')
    // One read after the write, of the user's own row and its flag alone: no goal is read.
    expect(mockSelect).toHaveBeenCalledTimes(1)
    expect(mockSelect).toHaveBeenCalledWith({ fixed: 'events.fixed' })
    expect(mockSelectWhere).toHaveBeenCalledWith(OWNED_BY_B)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('answers Not found when there is no such row of the user’s', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { unlessFixed: true })

    expect(result).toEqual({ error: 'Not found' })
  })

  it('without it, the DELETE is unconditional and nothing is read: the app deletes fixed events', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, {})

    expect(result).toEqual({ error: 'Not found' })
    expect(mockDeleteWhere).toHaveBeenCalledWith(OWNED_BY_B)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it.each([
    ['no options', undefined],
    ['empty options', {}],
    ['unlessFixed: false', { unlessFixed: false }],
  ])(
    'with %s the DELETE carries no goal condition: the app deletes a done event',
    async (_, options) => {
      mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

      const result = await deleteEventFor(USER_B, { id: EVENT_ID }, options)

      expect(result).toEqual({ data: { success: true } })
      expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
      expect(mockDeleteWhere).toHaveBeenCalledWith(OWNED_BY_B)
      expect(sql).not.toHaveBeenCalled()
    },
  )
})

describe('the goal condition is a delete’s alone', () => {
  it('an UPDATE with unlessFixed carries the fixed condition alone: a done event can be edited', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([storedRow({ title: 'Race day' })])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, title: 'Race day' },
      { unlessFixed: true },
    )

    expect(result).toEqual({ data: storedRow({ title: 'Race day' }) })
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_BY_B_AND_NOT_FIXED)
    expect(sql).not.toHaveBeenCalled()
  })
})

describe('deleteEventFor', () => {
  it('deletes only the given user’s row', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID })

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenCalledWith(OWNED_BY_B)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('answers Not found when nothing of the user’s matched', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])

    expect(await deleteEventFor(USER_B, { id: EVENT_ID })).toEqual({ error: 'Not found' })
  })

  it('rejects a malformed id before touching the database', async () => {
    const result = await deleteEventFor(USER_B, { id: 'not-a-uuid' })

    expect(result).toHaveProperty('error')
    expect(mockDelete).not.toHaveBeenCalled()
  })
})

// What the MCP `update_event` null rule rests on (docs/agents/mcp-core.md):
// the core already reads an absent key as "unchanged" and a null as "clear".
describe('updateEventFor clearing location and description', () => {
  const STORED = { location: 'Main St', description: 'Bring the form' }

  it('writes null for a key sent as null, and leaves the other alone', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow(STORED)])
    mockUpdateReturning.mockResolvedValueOnce([storedRow({ ...STORED, location: null })])

    const result = await updateEventFor(USER_B, { id: EVENT_ID, location: null })

    expect(result).toEqual({ data: storedRow({ ...STORED, location: null }) })
    const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(written.location).toBeNull()
    expect('description' in written).toBe(false)
    expect('title' in written).toBe(false)
  })

  it('writes neither when neither was sent', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow(STORED)])
    mockUpdateReturning.mockResolvedValueOnce([storedRow({ ...STORED, title: 'Long run' })])

    await updateEventFor(USER_B, { id: EVENT_ID, title: 'Long run' })

    const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect('location' in written).toBe(false)
    expect('description' in written).toBe(false)
  })

  it('refuses a null title before anything is read', async () => {
    const result = await updateEventFor(USER_B, { id: EVENT_ID, title: null })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('with unlessFixed, a clear still carries the fixed condition in its WHERE', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([storedRow({ ...STORED, fixed: true })])
      .mockResolvedValueOnce([{ id: EVENT_ID }])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateEventFor(
      USER_B,
      { id: EVENT_ID, description: null },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_BY_B_AND_NOT_FIXED)
  })
})
