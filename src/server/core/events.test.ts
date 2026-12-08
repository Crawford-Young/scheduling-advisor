import { describe, it, expect, vi, beforeEach } from 'vitest'

// The userId-parameter core (cybond-specs#37): identity is the caller's
// argument, never a session read, and every statement is scoped to it. The
// full create/update/delete behaviour is pinned through the action wrappers in
// src/server/actions/events.test.ts; these cases pin the core's own contract.

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockInsertReturning }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockInsertValues }))

const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockSelectLimit }))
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

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({
  resolveSharingFor: vi.fn().mockResolvedValue({
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
  }),
}))

vi.mock('@/db', () => ({
  db: { insert: mockInsert, select: mockSelect, update: mockUpdate, delete: mockDelete },
}))

vi.mock('@/db/schema', () => ({
  events: { id: 'events.id', userId: 'events.userId' },
}))

vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
}))

import { createEventFor, deleteEventFor, updateEventFor } from '@/server/core/events'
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
  vi.clearAllMocks()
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

  it('merges over the stored row and re-validates before writing', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])

    // An endAt-only edit that would invert the stored start.
    const result = await updateEventFor(USER_B, { id: EVENT_ID, endAt: '2026-01-05T17:00:00.000Z' })

    expect(result).toHaveProperty('error')
    expect(mockUpdate).not.toHaveBeenCalled()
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
