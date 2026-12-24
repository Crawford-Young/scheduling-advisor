import { describe, it, expect, vi, beforeEach } from 'vitest'

// Cy's event writes (#257): the session user's id from the chat route, the
// shared fail-open limiter, then the core write with `{ unlessFixed: true }`,
// so the fixed check is in the statement's own WHERE and an event fixed in the
// app after any earlier read is still not touched. The real core runs here
// against a mocked database, so these cases read the statements it sends.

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

const mockCheckRateLimit = vi.hoisted(() => vi.fn())

vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
// Loaded by the event core for a delete in the app (#1119), which nothing here makes.
vi.mock('@/server/generation', () => ({ refillHeldDays: vi.fn() }))
vi.mock('@/server/google-import/released-starts', () => ({ heldDaySeriesIds: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({ resolveSharingFor: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: mockSelect, update: mockUpdate, delete: mockDelete },
}))
vi.mock('@/db/schema', () => ({
  events: { id: 'events.id', userId: 'events.userId', fixed: 'events.fixed' },
  goals: {
    table: 'goals',
    doneEventId: 'goals.doneEventId',
    userId: 'goals.userId',
    archivedAt: 'goals.archivedAt',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  sql: vi.fn((strings: readonly string[], ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))

import { revalidatePath } from 'next/cache'
import { CHAT_TOOL_DEFINITIONS, EVENT_TARGET_KEYS } from '@/lib/chat/tool-definitions'
import {
  CHAT_EVENT_UPDATE_KEYS,
  CHAT_FIXED_REFUSAL,
  CHAT_GOAL_DONE_REFUSAL,
  countChatConfirm,
  deleteChatEvent,
  updateChatEvent,
} from '@/server/chat-event-writes'

const USER = 'user-robin'
const EVENT_ID = '550e8400-e29b-41d4-a716-446655440000'

const OWNED = {
  op: 'and',
  args: [
    { op: 'eq', col: 'events.id', val: EVENT_ID },
    { op: 'eq', col: 'events.userId', val: USER },
  ],
}
const OWNED_AND_NOT_FIXED = {
  op: 'and',
  args: [OWNED, { op: 'eq', col: 'events.fixed', val: false }],
}
// No active goal of the caller's names the row as its done event (#279).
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
    USER,
    'goals.archivedAt',
  ],
}

function storedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    userId: USER,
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
  mockCheckRateLimit.mockResolvedValue('ok')
})

describe('updateChatEvent', () => {
  it('writes through the core with the fixed check in the UPDATE’s own WHERE', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([storedRow({ title: 'Race day' })])

    const result = await updateChatEvent(USER, { id: EVENT_ID, title: 'Race day' })

    expect(result).toEqual({ data: storedRow({ title: 'Race day' }) })
    expect(mockUpdateWhere).toHaveBeenCalledTimes(1)
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_AND_NOT_FIXED)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('leaves a row fixed after the read alone and answers Cy’s fixed refusal', async () => {
    // The core's read saw the row not fixed; the person fixed it before the UPDATE ran.
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ id: EVENT_ID }])

    const result = await updateChatEvent(USER, { id: EVENT_ID, title: 'Renamed' })

    expect(result).toEqual({ error: CHAT_FIXED_REFUSAL })
    expect(CHAT_FIXED_REFUSAL).toBe('That event is fixed; you can change it yourself.')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('answers Cy’s fixed refusal for a move of a fixed event, writing nothing', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ fixed: true })])

    const result = await updateChatEvent(USER, {
      id: EVENT_ID,
      startAt: '2026-01-05T19:00:00.000Z',
      endAt: '2026-01-05T20:00:00.000Z',
    })

    expect(result).toEqual({ error: CHAT_FIXED_REFUSAL })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('answers Not found for another user’s event, and the write binds the owner', async () => {
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await updateChatEvent(USER, { id: EVENT_ID, title: 'x' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockSelectWhere).toHaveBeenCalledWith(OWNED)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('builds the core input field by field: no other key reaches the core', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ fixed: true })])
    mockUpdateReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ id: EVENT_ID }])
    const forged = {
      id: EVENT_ID,
      title: 'Moved',
      startAt: '2026-01-05T19:00:00.000Z',
      endAt: '2026-01-05T20:00:00.000Z',
      fixed: false,
      allowFixed: true,
      unlessFixed: false,
      visibility: 'public',
      userId: 'someone-else',
    }

    const result = await updateChatEvent(USER, forged as never)

    // `fixed: false` beside a move would lift the app's guard; it never arrives.
    expect(result).toEqual({ error: CHAT_FIXED_REFUSAL })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockSelectWhere).toHaveBeenCalledWith(OWNED)
  })

  it('forwards every field Cy may send', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([storedRow()])
    const details = [{ id: 'n1', kind: 'note', text: 'Bring water', shared: false }] as const

    await updateChatEvent(USER, {
      id: EVENT_ID,
      title: 'Swim',
      startAt: '2026-01-06T18:00:00.000Z',
      endAt: '2026-01-06T19:00:00.000Z',
      allDay: false,
      color: '#3b82f6',
      location: 'Pool',
      description: 'Laps',
      status: 'completed',
      details,
    })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Swim',
        startAt: new Date('2026-01-06T18:00:00.000Z'),
        endAt: new Date('2026-01-06T19:00:00.000Z'),
        allDay: false,
        color: '#3b82f6',
        location: 'Pool',
        description: 'Laps',
        status: 'completed',
        details,
      }),
    )
    // Every listed key reaches the write, so a key added to the list without
    // its assignment in coreUpdateInput fails here.
    const written = Object.keys(mockUpdateSet.mock.calls[0]?.[0] as Record<string, unknown>)
    expect(written).toEqual(expect.arrayContaining([...CHAT_EVENT_UPDATE_KEYS]))
  })

  it('passes a validation error through unchanged', async () => {
    const result = await updateChatEvent(USER, { id: EVENT_ID, title: '' })

    expect(result).toEqual({ error: expect.objectContaining({ fieldErrors: expect.anything() }) })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('checks the limiter for the session user and writes nothing when limited', async () => {
    mockCheckRateLimit.mockResolvedValueOnce('limited')

    const result = await updateChatEvent(USER, { id: EVENT_ID, title: 'x' })

    expect(result).toEqual({ error: 'Too many requests' })
    expect(mockCheckRateLimit).toHaveBeenCalledWith(USER)
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('the keys updateChatEvent forwards', () => {
  it('are the updateEvent tool schema keys, with addDetails arriving as details', () => {
    const schemaKeys = Object.keys(CHAT_TOOL_DEFINITIONS.updateEvent.inputSchema.shape)
    // The target expectations (cybond-specs#51) are the tool's own check, never written.
    const notForwarded: readonly string[] = ['addDetails', 'id', ...EVENT_TARGET_KEYS]
    const toolKeys = schemaKeys.filter((key) => !notForwarded.includes(key))

    expect(CHAT_EVENT_UPDATE_KEYS.filter((key) => key !== 'details').sort()).toEqual(
      toolKeys.sort(),
    )
    expect(schemaKeys).toEqual(expect.arrayContaining(['id', 'addDetails', ...EVENT_TARGET_KEYS]))
    expect(CHAT_EVENT_UPDATE_KEYS).toContain('details')
  })
})

describe('countChatConfirm', () => {
  it.each([
    ['ok', true],
    ['limited', false],
    ['unavailable', false],
  ])('failing closed, answers a limiter that says %s with %s', async (outcome, allowed) => {
    mockCheckRateLimit.mockResolvedValueOnce(outcome)

    await expect(countChatConfirm(USER)).resolves.toBe(allowed)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(USER, { failClosed: true })
  })
})

describe('a write the caller already counted', () => {
  it('does not run the limiter a second time', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([storedRow()])
    mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

    await updateChatEvent(USER, { id: EVENT_ID, title: 'x' }, 'counted')
    await deleteChatEvent(USER, EVENT_ID, 'counted')

    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    expect(mockUpdateWhere).toHaveBeenCalledTimes(1)
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
  })

  // cybond-specs#50: every "Confirm all" item writes `counted`; it keeps the fixed check.
  it('keeps the fixed check in the write’s own WHERE', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([storedRow()])
    mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

    await updateChatEvent(USER, { id: EVENT_ID, title: 'x' }, 'counted')
    await deleteChatEvent(USER, EVENT_ID, 'counted')

    expect(mockUpdateWhere).toHaveBeenCalledWith(OWNED_AND_NOT_FIXED)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [OWNED_AND_NOT_FIXED, NOT_A_GOALS_DONE_EVENT],
    })
  })
})

describe('deleteChatEvent', () => {
  it('deletes with the fixed and the goal conditions in the DELETE’s own WHERE', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: EVENT_ID }])

    const result = await deleteChatEvent(USER, EVENT_ID)

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [OWNED_AND_NOT_FIXED, NOT_A_GOALS_DONE_EVENT],
    })
  })

  it('leaves a fixed row alone and answers Cy’s fixed refusal', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ fixed: true }])

    await expect(deleteChatEvent(USER, EVENT_ID)).resolves.toEqual({ error: CHAT_FIXED_REFUSAL })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('leaves an active goal’s done event alone and says where the person can delete it', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ fixed: false }])

    await expect(deleteChatEvent(USER, EVENT_ID)).resolves.toEqual({
      error: CHAT_GOAL_DONE_REFUSAL,
    })
    expect(CHAT_GOAL_DONE_REFUSAL).toMatch(/goals as done/)
    expect(CHAT_GOAL_DONE_REFUSAL).toMatch(/delete it in the app/)
  })

  it('answers Not found when no row of the user’s is there', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([])

    await expect(deleteChatEvent(USER, EVENT_ID)).resolves.toEqual({ error: 'Not found' })
  })

  it('writes nothing when limited', async () => {
    mockCheckRateLimit.mockResolvedValueOnce('limited')

    await expect(deleteChatEvent(USER, EVENT_ID)).resolves.toEqual({ error: 'Too many requests' })
    expect(mockCheckRateLimit).toHaveBeenCalledWith(USER)
    expect(mockDelete).not.toHaveBeenCalled()
  })
})
