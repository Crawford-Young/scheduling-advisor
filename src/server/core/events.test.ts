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
  events: { id: 'events.id', userId: 'events.userId', fixed: 'events.fixed' },
}))

vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
}))

import {
  FIXED_EVENT_ERROR,
  createEventFor,
  deleteEventFor,
  updateEventFor,
} from '@/server/core/events'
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

describe('deleteEventFor with unlessFixed', () => {
  it('puts the fixed condition in the DELETE’s own WHERE', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { unlessFixed: true })

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenCalledWith(OWNED_BY_B_AND_NOT_FIXED)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('reports the refusal when the row is still there: it was fixed, so nothing went', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ id: EVENT_ID }])

    const result = await deleteEventFor(USER_B, { id: EVENT_ID }, { unlessFixed: true })

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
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
