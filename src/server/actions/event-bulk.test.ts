import { describe, it, expect, vi, beforeEach } from 'vitest'

// The ownership/fixed read: select({ id, fixed, startAt }).from(events).where(...)
const mockSelectWhere = vi.hoisted(() => vi.fn())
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

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: mockSelect, update: mockUpdate, delete: mockDelete },
}))
vi.mock('@/db/schema', () => ({
  events: { id: 'events.id', userId: 'events.userId', fixed: 'events.fixed', startAt: 'e.s' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  inArray: vi.fn((col: unknown, vals: unknown) => ({ op: 'inArray', col, vals })),
}))

import { moveEvents, deleteEvents, editEvents } from '@/server/actions/event-bulk'
import { revalidatePath } from 'next/cache'

const A = '550e8400-e29b-41d4-a716-446655440000'
const B = '550e8400-e29b-41d4-a716-446655440001'
const START = '2026-01-05T09:00:00.000Z'

function stored(id: string, fixed = false, startAt = START): Record<string, unknown> {
  return { id, fixed, startAt: new Date(startAt) }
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

// One row's WHERE: its id AND the session user.
function rowOwnedBy(id: string): unknown {
  return {
    op: 'and',
    args: [
      { op: 'eq', col: 'events.id', val: id },
      { op: 'eq', col: 'events.userId', val: 'user-123' },
    ],
  }
}

const MOVE_A = { id: A, startAt: '2026-01-06T09:00:00.000Z', endAt: '2026-01-06T10:00:00.000Z' }

beforeEach(() => {
  vi.clearAllMocks()
  // Drop queued once-values a test left unconsumed (it returned early).
  for (const m of [mockSelectWhere, mockUpdateReturning, mockDeleteReturning, mockLimit]) {
    m.mockReset()
  }
  mockLimit.mockResolvedValue({ success: true })
  mockSelectWhere.mockResolvedValue([stored(A), stored(B)])
  mockUpdateReturning.mockImplementation(() => Promise.resolve([{ id: A }]))
  mockDeleteReturning.mockResolvedValue([{ id: A }, { id: B }])
})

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

  it('writes each move by id AND user, re-arming the reminder when the start moves', async () => {
    mockUpdateReturning.mockResolvedValueOnce([{ id: A }]).mockResolvedValueOnce([{ id: B }])
    const sameStart = { id: B, startAt: START, endAt: '2026-01-05T11:00:00.000Z' }
    const result = await moveEvents({ moves: [MOVE_A, sameStart] })
    expect(result).toEqual({ data: [{ id: A }, { id: B }] })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(1, {
      startAt: new Date(MOVE_A.startAt),
      endAt: new Date(MOVE_A.endAt),
      updatedAt: expect.any(Date),
      reminderSentAt: null,
    })
    // B's start is unchanged (a resize): its reminder stays as it is.
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, {
      startAt: new Date(START),
      endAt: new Date(sameStart.endAt),
      updatedAt: expect.any(Date),
    })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, rowOwnedBy(A))
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, rowOwnedBy(B))
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/habits')
  })

  it('moves a stored-fixed row when allowFixed is set (a human confirmed it)', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A, true)])
    const result = await moveEvents({ moves: [MOVE_A], allowFixed: true })
    expect(result).toEqual({ data: [{ id: A }] })
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('reports a row that vanished between the read and the write as Not found', async () => {
    mockUpdateReturning.mockResolvedValueOnce([])
    expect(await moveEvents({ moves: [MOVE_A] })).toEqual({ error: 'Not found' })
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
    expect(mockDeleteWhere).toHaveBeenCalledWith(ownedBy([A, B]))
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })

  it('deletes a stored-fixed row when allowFixed is set', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A, true), stored(B)])
    expect(await deleteEvents({ ids: [A, B], allowFixed: true })).toEqual({
      data: { count: 2 },
    })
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
    expect(mockUpdateWhere).toHaveBeenCalledWith(ownedBy([A, B]))
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('un-fixes stored-fixed rows only with allowFixed', async () => {
    mockSelectWhere.mockResolvedValueOnce([stored(A, true)])
    mockUpdateReturning.mockResolvedValueOnce([{ id: A }])
    expect(await editEvents({ ids: [A], patch: { fixed: false }, allowFixed: true })).toEqual({
      data: [{ id: A }],
    })
  })
})
