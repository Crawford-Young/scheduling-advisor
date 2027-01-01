import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// The ownership/fixed read: select({ id, fixed }).from(events).where(...)
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSaveSessions = vi.hoisted(() => vi.fn())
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

const mockLimit = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true }))

// The one-statement move (#176); its SQL is tested in src/server/event-moves.test.ts.
const mockMoveEventRows = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
// The series stamp's SQL needs the real `sql`, which the drizzle mock above leaves out (#473).
vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: { op: 'seriesStamp' } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
// The write guard (#247), its SQL tested in src/server/event-moves.test.ts: a
// marker carrying what it was built from.
vi.mock('@/server/event-moves', () => ({
  moveEventRows: mockMoveEventRows,
  everyRowWritable: (guard: unknown) => ({ op: 'everyRowWritable', guard }),
}))
vi.mock('@/db', () => ({
  db: { select: mockSelect, update: mockUpdate, delete: mockDelete },
}))
vi.mock('@/server/google-import/links', () => ({ isImportedSeries: vi.fn(async () => false) }))
// A delete's own statement for the import: src/server/google-import/merge-links.test.ts.
vi.mock('@/server/google-import/merge-links', () => ({ listAgain: vi.fn() }))
// Runs the save it is given; what it records beside it is sharing-choices.test.ts's.
vi.mock('@/server/core/sharing-choices', () => ({
  saveSessionsFor: (userId: string, save: { set: unknown; where: unknown }) => {
    mockSaveSessions(userId, save)
    return mockUpdate('events').set(save.set).where(save.where).returning()
  },
}))
// The delete that notes an imported day (cybond-specs#91), its SQL tested in
// src/server/delete-sessions.test.ts: here it is the plain delete it carries.
vi.mock('@/server/delete-sessions', () => ({
  deleteSessions: (userId: string, ids: string[], allowed: unknown) =>
    mockDelete('events')
      .where({
        op: 'and',
        args: [
          { op: 'eq', col: 'events.userId', val: userId },
          { op: 'inArray', col: 'events.id', vals: ids },
          allowed,
        ],
      })
      .returning(),
}))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
  events: { id: 'events.id', userId: 'events.userId', fixed: 'events.fixed' },
}))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  inArray: vi.fn((col: unknown, vals: unknown) => ({ op: 'inArray', col, vals })),
}))

import { moveEvents, deleteEvents, editEvents } from '@/server/actions/event-bulk'
import { revalidatePath } from 'next/cache'
import { TIME_CHANGED_ELSEWHERE } from '@/lib/time-changed'

const A = '550e8400-e29b-41d4-a716-446655440000'
const B = '550e8400-e29b-41d4-a716-446655440001'
const START = '2026-01-05T09:00:00.000Z'

function stored(id: string, fixed = false): Record<string, unknown> {
  return { id, fixed }
}

// The WHERE a statement must carry, as the drizzle-orm mock builds it: the
// session user AND the ids, combined in one and(). Dropping either fails.
function ownedBy(ids: readonly string[]): unknown {
  return {
    op: 'and',
    args: [
      { op: 'eq', col: 'events.userId', val: 'user-123' },
      { op: 'inArray', col: 'events.id', vals: ids },
    ],
  }
}

// The WHERE a delete or edit must carry: the session user AND the ids AND
// the guard (#247) on the same ids and confirmation, in one and().
function guardedBy(ids: readonly string[], allowFixed = false): unknown {
  return {
    op: 'and',
    args: [
      { op: 'eq', col: 'events.userId', val: 'user-123' },
      { op: 'inArray', col: 'events.id', vals: ids },
      { op: 'everyRowWritable', guard: { userId: 'user-123', ids, allowFixed } },
    ],
  }
}

const MOVE_A = { id: A, startAt: '2026-01-06T09:00:00.000Z', endAt: '2026-01-06T10:00:00.000Z' }

beforeEach(() => {
  vi.clearAllMocks()
  // Drop queued once-values a test left unconsumed (it returned early).
  for (const m of [
    mockSelectWhere,
    mockUpdateReturning,
    mockDeleteReturning,
    mockLimit,
    mockMoveEventRows,
  ]) {
    m.mockReset()
  }
  mockLimit.mockResolvedValue({ success: true })
  mockSelectWhere.mockResolvedValue([stored(A), stored(B)])
  mockUpdateReturning.mockImplementation(() => Promise.resolve([{ id: A }]))
  mockDeleteReturning.mockResolvedValue([{ id: A }, { id: B }])
  mockMoveEventRows.mockImplementation((_db: unknown, plan: { moves: { id: string }[] }) =>
    Promise.resolve(plan.moves.map((m) => ({ id: m.id }))),
  )
})

const WRITE_FAILED = "Couldn't save that change. Try again."

describe('module export shape', () => {
  it('every export is a function (use server contract)', async () => {
    const mod = await import('@/server/actions/event-bulk')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe.each([
  ['moveEvents', () => moveEvents({ moves: [MOVE_A] })],
  ['deleteEvents', () => deleteEvents({ ids: [A] })],
  ['editEvents', () => editEvents({ ids: [A], patch: { color: 'blue' } })],
])('%s guards', (_name, call) => {
  it('returns Unauthorized without a session and never reads', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await call()).toEqual({ error: 'Unauthorized' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate limited', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await call()).toEqual({ error: 'Too many requests' })
    expect(mockLimit).toHaveBeenCalledWith('user-123')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("returns Not found when any id is not the caller's, writing nothing", async () => {
    mockSelectWhere.mockResolvedValueOnce([])
    expect(await call()).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockMoveEventRows).not.toHaveBeenCalled()
  })

  it('reads by the session user AND the ids, in one WHERE', async () => {
    await call()
    expect(mockSelectWhere).toHaveBeenCalledWith(ownedBy([A]))
  })

  it('refuses a stored-fixed row unless allowFixed is set', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A, true)])
    expect(await call()).toEqual({ error: 'This event is fixed' })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockMoveEventRows).not.toHaveBeenCalled()
  })
})

describe('moveEvents', () => {
  it('rejects invalid input: empty, end before start, duplicate ids, extra keys', async () => {
    for (const input of [
      { moves: [] },
      { moves: [{ ...MOVE_A, endAt: MOVE_A.startAt }] },
      { moves: [MOVE_A, MOVE_A] },
      { moves: [MOVE_A], userId: 'other' },
      { moves: [{ ...MOVE_A, id: 'nope' }] },
    ]) {
      const result = await moveEvents(input)
      expect(result).toHaveProperty('error')
      expect((result as { error: unknown }).error).not.toBe('Not found')
    }
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('writes every move in ONE statement, scoped to the session user (#176)', async () => {
    const sameStart = { id: B, startAt: START, endAt: '2026-01-05T11:00:00.000Z' }
    const result = await moveEvents({ moves: [MOVE_A, sameStart] })
    expect(result).toEqual({ data: [{ id: A }, { id: B }] })
    expect(mockMoveEventRows).toHaveBeenCalledTimes(1)
    expect(mockMoveEventRows).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-123',
      moves: [MOVE_A, sameStart],
      now: expect.any(Date),
      allowFixed: false,
    })
    // Never a per-row update: a failure part-way would leave some events moved.
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  describe('with the time the drag started from', () => {
    const HELD = { startAt: new Date(START), endAt: new Date(MOVE_A.endAt), allDay: false }
    const SEEN = { startAt: START, endAt: MOVE_A.endAt, allDay: false }

    it('moves an event whose time still reads so', async () => {
      mockSelectWhere.mockResolvedValueOnce([{ ...stored(A), ...HELD }])
      expect(await moveEvents({ moves: [{ ...MOVE_A, timeSeen: SEEN }] })).toEqual({
        data: [{ id: A }],
      })
    })

    it('moves nothing when it changed since, and names the time stored now', async () => {
      const endAt = '2026-01-05T17:00:00.000Z'
      mockSelectWhere.mockResolvedValueOnce([
        { ...stored(B), ...HELD },
        { ...stored(A), ...HELD, endAt: new Date(endAt) },
      ])
      const result = await moveEvents({
        moves: [
          { ...MOVE_A, timeSeen: SEEN },
          { ...MOVE_A, id: B, timeSeen: SEEN },
        ],
      })
      const current = { ...SEEN, endAt }
      expect(result).toEqual({
        error: TIME_CHANGED_ELSEWHERE,
        current,
        retimed: [{ id: A, current }],
      })
      expect(mockMoveEventRows).not.toHaveBeenCalled()
      expect(revalidatePath).not.toHaveBeenCalled()
    })

    it('names every event of a group whose time changed since', async () => {
      const endAt = '2026-01-05T17:00:00.000Z'
      mockSelectWhere.mockResolvedValueOnce([
        { ...stored(A), ...HELD, endAt: new Date(endAt) },
        { ...stored(B), ...HELD, allDay: true },
      ])
      const result = await moveEvents({
        moves: [
          { ...MOVE_A, timeSeen: SEEN },
          { ...MOVE_A, id: B, timeSeen: SEEN },
        ],
      })
      expect(result).toMatchObject({
        retimed: [
          { id: A, current: { ...SEEN, endAt } },
          { id: B, current: { ...SEEN, allDay: true } },
        ],
      })
    })

    it('names the time stored now when it changed between the read and the write', async () => {
      const endAt = '2026-01-05T17:00:00.000Z'
      mockSelectWhere
        .mockResolvedValueOnce([{ ...stored(A), ...HELD }])
        .mockResolvedValueOnce([{ ...stored(A), ...HELD, endAt: new Date(endAt) }])
      mockMoveEventRows.mockResolvedValueOnce([])

      const result = await moveEvents({ moves: [{ ...MOVE_A, timeSeen: SEEN }] })

      expect(result).toMatchObject({
        error: TIME_CHANGED_ELSEWHERE,
        current: { ...SEEN, endAt },
      })
      expect(revalidatePath).not.toHaveBeenCalled()
    })

    it('says fixed when the event was fixed between the read and the write', async () => {
      mockSelectWhere
        .mockResolvedValueOnce([{ ...stored(A), ...HELD }])
        .mockResolvedValueOnce([{ ...stored(A, true), ...HELD }])
      mockMoveEventRows.mockResolvedValueOnce([])

      expect(await moveEvents({ moves: [{ ...MOVE_A, timeSeen: SEEN }] })).toEqual({
        error: 'This event is fixed',
      })
    })
  })

  it('moves more than 50 events in the one statement (#177)', async () => {
    const many = Array.from({ length: 60 }, () => ({ ...MOVE_A, id: crypto.randomUUID() }))
    mockSelectWhere.mockResolvedValueOnce(many.map((m) => stored(m.id)))
    const result = await moveEvents({ moves: many })
    expect(result).toEqual({ data: many.map((m) => ({ id: m.id })) })
    expect(mockMoveEventRows).toHaveBeenCalledTimes(1)
  })

  it('moves a stored-fixed row when allowFixed is set (a human confirmed it)', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A, true)])
    const result = await moveEvents({ moves: [MOVE_A], allowFixed: true })
    expect(result).toEqual({ data: [{ id: A }] })
    expect(mockMoveEventRows).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ allowFixed: true }),
    )
  })

  it('reports a row that vanished between the read and the write as Not found', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A)])
    mockMoveEventRows.mockResolvedValueOnce([])
    expect(await moveEvents({ moves: [MOVE_A] })).toEqual({ error: 'Not found' })
    expect(mockMoveEventRows).toHaveBeenCalledTimes(1)
  })

  it('reports a write that moved none as failed when every row still reads writable', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A)]).mockResolvedValueOnce([stored(A)])
    mockMoveEventRows.mockResolvedValueOnce([])
    expect(await moveEvents({ moves: [MOVE_A] })).toEqual({ error: WRITE_FAILED })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('lets a failed write throw without revalidating', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A)])
    mockMoveEventRows.mockRejectedValueOnce(new Error('timestamp out of range'))
    await expect(moveEvents({ moves: [MOVE_A] })).rejects.toThrow('timestamp out of range')
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('deleteEvents', () => {
  it('rejects an empty or duplicate id list', async () => {
    expect(await deleteEvents({ ids: [] })).toHaveProperty('error')
    expect(await deleteEvents({ ids: [A, A] })).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("deletes the caller's rows in one statement", async () => {
    const result = await deleteEvents({ ids: [A, B] })
    expect(result).toEqual({ data: { count: 2 } })
    expect(mockDeleteWhere).toHaveBeenCalledWith(guardedBy([A, B]))
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })

  it('deletes a stored-fixed row when allowFixed is set', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A, true), stored(B)])
    expect(await deleteEvents({ ids: [A, B], allowFixed: true })).toEqual({
      data: { count: 2 },
    })
    expect(mockDeleteWhere).toHaveBeenCalledWith(guardedBy([A, B], true))
  })

  it('reports a guarded delete that removed nothing as failed, unrevalidated (#247)', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    expect(await deleteEvents({ ids: [A, B] })).toEqual({ error: WRITE_FAILED })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('a delete or edit whose guard held', () => {
  it.each([
    ['deleteEvents', () => deleteEvents({ ids: [A] }), mockDeleteReturning],
    ['editEvents', () => editEvents({ ids: [A], patch: { color: 'blue' } }), mockUpdateReturning],
  ])('%s says a row fixed since the read is Fixed, not gone', async (_, call, returning) => {
    mockSelectWhere.mockResolvedValueOnce([stored(A)]).mockResolvedValueOnce([stored(A, true)])
    returning.mockResolvedValueOnce([])
    expect(await call()).toEqual({ error: FIXED_EVENT_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    ['deleteEvents', () => deleteEvents({ ids: [A] }), mockDeleteReturning],
    ['editEvents', () => editEvents({ ids: [A], patch: { color: 'blue' } }), mockUpdateReturning],
  ])('%s says a row gone since the read is Not found', async (_, call, returning) => {
    mockSelectWhere.mockResolvedValueOnce([stored(A)]).mockResolvedValueOnce([])
    returning.mockResolvedValueOnce([])
    expect(await call()).toEqual({ error: 'Not found' })
  })
})

describe('editEvents', () => {
  it('rejects an empty patch, an unknown field, or a time field', async () => {
    for (const patch of [{}, { title: 'x' }, { startAt: START }, { visibility: 'everyone' }]) {
      expect(await editEvents({ ids: [A], patch })).toHaveProperty('error')
    }
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('applies only the shared fields given, to every id', async () => {
    mockUpdateReturning.mockResolvedValueOnce([{ id: A }, { id: B }])
    const result = await editEvents({
      ids: [A, B],
      patch: { color: null, visibility: 'friends', fixed: true },
    })
    expect(result).toEqual({ data: [{ id: A }, { id: B }] })
    expect(mockUpdateSet).toHaveBeenCalledWith({
      color: null,
      visibility: 'friends',
      fixed: true,
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateWhere).toHaveBeenCalledWith(guardedBy([A, B]))
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    // The person's patch is what it may record.
    expect(mockSaveSessions).toHaveBeenCalledWith(
      'user-123',
      expect.objectContaining({
        ids: [A, B],
        sent: { color: null, visibility: 'friends', fixed: true },
      }),
    )
  })

  it('un-fixes stored-fixed rows only with allowFixed', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A, true)])
    mockUpdateReturning.mockResolvedValueOnce([{ id: A }])
    expect(await editEvents({ ids: [A], patch: { fixed: false }, allowFixed: true })).toEqual({
      data: [{ id: A }],
    })
    expect(mockUpdateWhere).toHaveBeenCalledWith(guardedBy([A], true))
  })

  it('reports a guarded edit that changed nothing as failed, unrevalidated (#247)', async () => {
    mockUpdateReturning.mockResolvedValueOnce([])
    expect(await editEvents({ ids: [A, B], patch: { color: 'blue' } })).toEqual({
      error: WRITE_FAILED,
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
