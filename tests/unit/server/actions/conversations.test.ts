import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { z } from 'zod'

// model-tiers.ts eagerly constructs anthropic models from @/lib/ai at import
// time, which triggers real env validation — mock it out so this suite only
// exercises modelTierSchema's enum shape (model-tiers.test.ts owns the rest).
vi.mock('@/lib/chat/model-tiers', () => ({
  modelTierSchema: z.enum(['sonnet', 'opus']),
}))

// ── DB mock ───────────────────────────────────────────────────────────────────
const mockReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() => vi.fn(() => ({ returning: mockReturning })))
const mockInsert = vi.hoisted(() => vi.fn(() => ({ values: mockInsertValues })))

const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn(() => ({ where: mockUpdateWhere })))
const mockUpdate = vi.hoisted(() => vi.fn(() => ({ set: mockUpdateSet })))

const mockLimit = vi.hoisted(() => vi.fn())
const mockOrderBy = vi.hoisted(() => vi.fn(() => ({ limit: mockLimit })))
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSelectFrom = vi.hoisted(() => vi.fn(() => ({ where: mockSelectWhere })))
const mockSelect = vi.hoisted(() => vi.fn(() => ({ from: mockSelectFrom })))

vi.mock('@/db', () => ({
  db: { insert: mockInsert, update: mockUpdate, select: mockSelect },
}))
vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-1' } }),
}))
vi.mock('@/server/queries/conversations', () => ({
  getConversationMessages: vi.fn(),
}))
const revalidatePathMock = vi.hoisted(() => vi.fn())
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidatePathMock(path) }))

import {
  createConversation,
  openNewConversation,
  deleteConversation,
  setConversationTitle,
  setConversationModel,
  bumpConversationExpiry,
  getLatestConversation,
  getConversationMessagesAction,
} from '@/server/actions/conversations'
import { getConversationMessages } from '@/server/queries/conversations'
import type { ModelTier } from '@/lib/chat/model-tiers'

// Helper: wires the select().from().where().orderBy().limit() chain used by
// getLatestConversation to resolve with the given rows.
function mockDbSelectReturning(
  rows: ReadonlyArray<{ id: string; title: string | null; model: ModelTier }>,
): void {
  mockSelectWhere.mockReturnValue({ orderBy: mockOrderBy })
  mockLimit.mockResolvedValue(rows)
}

// ── createConversation ────────────────────────────────────────────────────────
describe('createConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockReturning.mockResolvedValue([{ id: 'conv-1' }])
  })

  it('creates a general conversation with correct fields', async () => {
    const result = await createConversation('general')
    expect(mockInsert).toHaveBeenCalledOnce()
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', type: 'general', title: null }),
    )
    expect(result).toEqual({ id: 'conv-1' })
  })

  it('creates a check_in conversation with date-stamped title', async () => {
    await createConversation('check_in')
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'check_in',
        title: expect.stringMatching(/daily check-in/i),
      }),
    )
  })

  it('sets expiresAt 30 days from now', async () => {
    const before = Date.now()
    await createConversation('general')
    const after = Date.now()
    const { expiresAt } = (mockInsertValues.mock.calls[0] as unknown as [{ expiresAt: Date }])[0]
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + thirtyDaysMs - 1000)
    expect(expiresAt.getTime()).toBeLessThanOrEqual(after + thirtyDaysMs + 1000)
  })

  it('throws if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(auth).mockResolvedValueOnce(null as any)
    await expect(createConversation('general')).rejects.toThrow('Unauthorized')
  })

  it('throws Insert failed when insert returns empty', async () => {
    mockReturning.mockResolvedValueOnce([])
    await expect(createConversation('general')).rejects.toThrow('Insert failed')
  })

  it('persists the passed model tier', async () => {
    await createConversation('general', 'opus')
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ model: 'opus' }))
  })

  it('omits model when not provided, deferring to the db default', async () => {
    await createConversation('general')
    const inserted = (mockInsertValues.mock.calls[0] as unknown as [Record<string, unknown>])[0]
    expect(inserted).not.toHaveProperty('model')
  })
})

// ── openNewConversation ───────────────────────────────────────────────────────
describe('openNewConversation ("New conversation" on Reflections)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectWhere.mockReturnValue({ orderBy: mockOrderBy })
    mockLimit.mockResolvedValue([])
    mockReturning.mockResolvedValue([{ id: 'conv-new' }])
  })

  // The chained shape is this suite's own; the suites below resolve `where` directly.
  afterEach(() => {
    mockSelectWhere.mockReset()
  })

  it('inserts a general conversation when the caller has no empty one', async () => {
    await expect(openNewConversation()).resolves.toEqual({ id: 'conv-new' })
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', type: 'general', title: null }),
    )
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('returns the empty general conversation the caller already has, and inserts nothing', async () => {
    mockLimit.mockResolvedValue([{ id: 'conv-empty' }])
    await expect(openNewConversation()).resolves.toEqual({ id: 'conv-empty' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it("looks only among the session user's live, untitled general conversations with no message", async () => {
    const before = Date.now()
    await openNewConversation()
    const [condition] = mockSelectWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(condition)
    expect(sql).toBe(
      '("conversations"."user_id" = $1 and "conversations"."type" = $2' +
        ' and "conversations"."title" is null and "conversations"."deleted_at" is null' +
        ' and "conversations"."expires_at" > $3' +
        ' and not exists (select 1 from "messages"' +
        ' where "messages"."conversation_id" = "conversations"."id"))',
    )
    expect(params.slice(0, 2)).toEqual(['user-1', 'general'])
    expect(Date.parse(String(params[2]))).toBeGreaterThanOrEqual(before)
    // Oldest first: the pick does not move when a later empty row appears.
    const [order] = mockOrderBy.mock.calls[0] as unknown as [SQL]
    expect(new PgDialect().sqlToQuery(order).sql).toBe('"conversations"."created_at" asc')
    expect(mockLimit).toHaveBeenCalledWith(1)
  })

  it('gives a reused conversation a fresh 30 days and moves it to the top', async () => {
    mockLimit.mockResolvedValue([{ id: 'conv-empty' }])
    const before = Date.now()
    await openNewConversation()
    const [set] = mockUpdateSet.mock.calls[0] as unknown as [{ expiresAt: Date; updatedAt: Date }]
    const thirtyDays = 30 * 24 * 60 * 60 * 1000
    expect(set.expiresAt.getTime()).toBeGreaterThanOrEqual(before + thirtyDays - 5000)
    expect(set.updatedAt.getTime()).toBeGreaterThanOrEqual(before)
    const [target] = mockUpdateWhere.mock.calls[0] as unknown as [SQL]
    expect(new PgDialect().sqlToQuery(target).params).toEqual(['conv-empty'])
  })

  it('throws Unauthorized, reading and writing nothing, if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(openNewConversation()).rejects.toThrow('Unauthorized')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('throws Insert failed when the insert returns no row', async () => {
    mockReturning.mockResolvedValue([])
    await expect(openNewConversation()).rejects.toThrow('Insert failed')
  })

  it('takes no argument: identity comes from the session alone', () => {
    expect(openNewConversation).toHaveLength(0)
  })
})

// ── deleteConversation ────────────────────────────────────────────────────────
describe('deleteConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectWhere.mockResolvedValue([{ id: 'conv-1', userId: 'user-1' }])
    mockUpdateWhere.mockResolvedValue(undefined)
  })

  it('soft deletes by setting deletedAt', async () => {
    await deleteConversation('conv-1')
    expect(mockUpdate).toHaveBeenCalledOnce()
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ deletedAt: expect.any(Date) }),
    )
  })

  it('throws Unauthorized if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(auth).mockResolvedValueOnce(null as any)
    await expect(deleteConversation('conv-1')).rejects.toThrow('Unauthorized')
  })

  it('throws Forbidden if user does not own conversation', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: 'conv-1', userId: 'other-user' }])
    await expect(deleteConversation('conv-1')).rejects.toThrow('Forbidden')
  })

  it('throws NotFound if conversation does not exist', async () => {
    mockSelectWhere.mockResolvedValueOnce([])
    await expect(deleteConversation('conv-1')).rejects.toThrow('NotFound')
  })
})

// ── setConversationTitle ──────────────────────────────────────────────────────
describe('setConversationTitle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUpdateWhere.mockResolvedValue(undefined)
  })

  it('writes title when currently null', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: 'conv-1', userId: 'user-1', title: null }])
    await setConversationTitle('conv-1', 'My planning session')
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'My planning session' }),
    )
  })

  // #251: the list on /reflections must not keep reading "Untitled" until a reload.
  it('revalidates the Reflections list once the title is written', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: 'conv-1', userId: 'user-1', title: null }])
    await setConversationTitle('conv-1', 'My planning session')
    expect(revalidatePathMock).toHaveBeenCalledWith('/reflections')
    expect(mockUpdateWhere.mock.invocationCallOrder[0]).toBeLessThan(
      revalidatePathMock.mock.invocationCallOrder[0]!,
    )
  })

  it('revalidates nothing when it writes nothing', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { id: 'conv-1', userId: 'user-1', title: 'Existing title' },
    ])
    await setConversationTitle('conv-1', 'New title')
    expect(revalidatePathMock).not.toHaveBeenCalled()
  })

  it('is a no-op if title already set', async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { id: 'conv-1', userId: 'user-1', title: 'Existing title' },
    ])
    await setConversationTitle('conv-1', 'New title')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('throws Unauthorized if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(auth).mockResolvedValueOnce(null as any)
    await expect(setConversationTitle('conv-1', 'Title')).rejects.toThrow('Unauthorized')
  })

  it('throws Forbidden if user does not own conversation', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: 'conv-1', userId: 'other-user', title: null }])
    await expect(setConversationTitle('conv-1', 'Title')).rejects.toThrow('Forbidden')
  })

  it('is a no-op if conversation does not exist', async () => {
    mockSelectWhere.mockResolvedValueOnce([])
    await setConversationTitle('missing-id', 'Title')
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

// ── setConversationModel ──────────────────────────────────────────────────────
describe('setConversationModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUpdateWhere.mockResolvedValue(undefined)
  })

  it('updates the model tier when caller owns the conversation', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: 'conv-1', userId: 'user-1' }])
    await setConversationModel('conv-1', 'opus')
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ model: 'opus' }))
  })

  it('rejects an invalid model tier', async () => {
    await expect(setConversationModel('conv-1', 'gpt5' as unknown as ModelTier)).rejects.toThrow()
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('throws Unauthorized if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(setConversationModel('conv-1', 'sonnet')).rejects.toThrow('Unauthorized')
  })

  it('throws Forbidden if user does not own conversation', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: 'conv-1', userId: 'other-user' }])
    await expect(setConversationModel('conv-1', 'sonnet')).rejects.toThrow('Forbidden')
  })

  it('is a no-op if conversation does not exist', async () => {
    mockSelectWhere.mockResolvedValueOnce([])
    await setConversationModel('missing-id', 'sonnet')
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

// ── bumpConversationExpiry ────────────────────────────────────────────────────
describe('bumpConversationExpiry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectWhere.mockResolvedValue([{ id: 'conv-1', userId: 'user-1' }])
    mockUpdateWhere.mockResolvedValue(undefined)
  })

  it('sets expiresAt 30 days from now', async () => {
    const before = Date.now()
    await bumpConversationExpiry('conv-1')
    const after = Date.now()
    const { expiresAt } = (mockUpdateSet.mock.calls[0] as unknown as [{ expiresAt: Date }])[0]
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + thirtyDaysMs - 1000)
    expect(expiresAt.getTime()).toBeLessThanOrEqual(after + thirtyDaysMs + 1000)
  })

  it('updates the correct conversation', async () => {
    await bumpConversationExpiry('conv-1')
    expect(mockUpdate).toHaveBeenCalledOnce()
  })

  it('throws Unauthorized if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(auth).mockResolvedValueOnce(null as any)
    await expect(bumpConversationExpiry('conv-1')).rejects.toThrow('Unauthorized')
  })

  it('is a no-op if conversation does not exist or caller does not own it', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: 'conv-1', userId: 'other-user' }])
    await bumpConversationExpiry('conv-1')
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

// ── getLatestConversation ─────────────────────────────────────────────────────
describe('getLatestConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns newest non-expired conversation', async () => {
    mockDbSelectReturning([{ id: 'c1', title: 'Newest', model: 'sonnet' }])
    await expect(getLatestConversation()).resolves.toEqual({
      id: 'c1',
      title: 'Newest',
      model: 'sonnet',
    })
  })

  it('returns null when none', async () => {
    mockDbSelectReturning([])
    await expect(getLatestConversation()).resolves.toBeNull()
  })

  it('orders by updatedAt desc and limits to 1', async () => {
    mockDbSelectReturning([{ id: 'c1', title: 'Newest', model: 'sonnet' }])
    await getLatestConversation()
    expect(mockOrderBy).toHaveBeenCalledOnce()
    expect(mockLimit).toHaveBeenCalledWith(1)
  })

  it('throws Unauthorized if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(getLatestConversation()).rejects.toThrow('Unauthorized')
  })
})

// ── getConversationMessagesAction ─────────────────────────────────────────────
describe('getConversationMessagesAction', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectWhere.mockResolvedValue([{ id: 'c1', userId: 'user-1' }])
  })

  it('delegates to getConversationMessages after verifying ownership', async () => {
    vi.mocked(getConversationMessages).mockResolvedValue([
      { id: 'm1', role: 'user', content: 'hi' },
    ])
    await expect(getConversationMessagesAction('c1')).resolves.toHaveLength(1)
    expect(getConversationMessages).toHaveBeenCalledWith('c1')
  })

  it('throws Unauthorized if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(getConversationMessagesAction('c1')).rejects.toThrow('Unauthorized')
  })

  it('throws NotFound if conversation does not exist', async () => {
    mockSelectWhere.mockResolvedValueOnce([])
    await expect(getConversationMessagesAction('c1')).rejects.toThrow('NotFound')
  })

  it('throws Forbidden if user does not own conversation', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: 'c1', userId: 'other-user' }])
    await expect(getConversationMessagesAction('c1')).rejects.toThrow('Forbidden')
  })
})
