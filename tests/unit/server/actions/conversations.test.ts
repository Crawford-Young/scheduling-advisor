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
// #899, #872: the turn lock (Redis) and the newest-turn read, as the chat page reads them.
vi.mock('@/server/chat-turn-lock', () => ({ getChatTurnInFlight: vi.fn() }))
vi.mock('@/server/queries/chat-turns', () => ({ getNewestTurn: vi.fn() }))
const revalidatePathMock = vi.hoisted(() => vi.fn())
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidatePathMock(path) }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))

import {
  createConversation,
  openNewConversation,
  deleteConversation,
  setConversationTitle,
  setConversationModel,
  getLatestConversation,
  getConversationMessagesAction,
  getReplyPendingAction,
} from '@/server/actions/conversations'
import { getConversationMessages } from '@/server/queries/conversations'
import { getChatTurnInFlight } from '@/server/chat-turn-lock'
import { getNewestTurn } from '@/server/queries/chat-turns'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { CONVERSATION_TITLE_MAX_LENGTH } from '@/lib/chat/conversation-title'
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
  const mockReopened = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockReopened.mockResolvedValue([{ id: 'conv-empty' }])
    mockUpdateWhere.mockReturnValue({ returning: mockReopened })
    mockSelectWhere.mockReturnValue({ orderBy: mockOrderBy })
    mockLimit.mockResolvedValue([])
    mockReturning.mockResolvedValue([{ id: 'conv-new' }])
    vi.mocked(checkRateLimit).mockResolvedValue('ok')
  })

  // The chained shape is this suite's own; the suites below resolve `where` directly.
  afterEach(() => {
    mockSelectWhere.mockReset()
    mockUpdateWhere.mockReset()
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
  })

  // #266: the refresh is owner-bound too, not only the read that found the row.
  it('binds the refresh of a reused conversation to its id and the session user', async () => {
    mockLimit.mockResolvedValue([{ id: 'conv-empty' }])
    await openNewConversation()
    const [target] = mockUpdateWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(target)
    expect(sql).toBe(
      '("conversations"."id" = $1 and "conversations"."user_id" = $2' +
        ' and not exists (select 1 from "messages"' +
        ' where "messages"."conversation_id" = "conversations"."id"))',
    )
    expect(params).toEqual(['conv-empty', 'user-1'])
  })

  it('opens a new chat when the empty one was used before it was reopened (#1167)', async () => {
    mockLimit.mockResolvedValue([{ id: 'conv-empty' }])
    mockReopened.mockResolvedValue([])
    await expect(openNewConversation()).resolves.toEqual({ id: 'conv-new' })
  })

  // #266: a reused chat opens on the default tier, as a new row would, whatever
  // tier it was left on.
  it("resets a reused conversation's model to the column default", async () => {
    mockLimit.mockResolvedValue([{ id: 'conv-empty' }])
    await openNewConversation()
    const [set] = mockUpdateSet.mock.calls[0] as unknown as [{ model: SQL }]
    expect(new PgDialect().sqlToQuery(set.model).sql).toBe('default')
  })

  // #266: fails OPEN (the guard's default): it starts no model run, and a down
  // limiter must not stop a person opening a chat.
  it('spends the shared limiter for the session user, failing open', async () => {
    await openNewConversation()
    expect(checkRateLimit).toHaveBeenCalledExactlyOnceWith('user-1')
  })

  it('refuses, reading and writing nothing, once the caller is over the limit', async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce('limited')
    await expect(openNewConversation()).rejects.toThrow('Too many requests')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('throws Unauthorized, reading and writing nothing, if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(openNewConversation()).rejects.toThrow('Unauthorized')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
    expect(checkRateLimit).not.toHaveBeenCalled()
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
  const GUID = '3f0c1a52-8d1e-4b7a-9c3e-2a6f5d4b1c70'
  const dialect = new PgDialect()

  beforeEach(() => {
    vi.clearAllMocks()
    mockUpdateWhere.mockReturnValue({ returning: mockReturning })
    mockReturning.mockResolvedValue([{ id: GUID }])
  })

  it('soft deletes by setting deletedAt and returns no error', async () => {
    await expect(deleteConversation(GUID)).resolves.toEqual({})
    expect(mockUpdate).toHaveBeenCalledOnce()
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ deletedAt: expect.any(Date) }),
    )
  })

  it('binds the update to the id and the session user', async () => {
    await deleteConversation(GUID)
    const where = mockUpdateWhere.mock.calls[0]![0] as SQL
    const { sql, params } = dialect.sqlToQuery(where)
    expect(sql).toMatch(/^\("conversations"\."id" = \$1 and "conversations"\."user_id" = \$2\)$/)
    expect(params).toEqual([GUID, 'user-1'])
  })

  it('returns unauthorized and writes nothing when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(auth).mockResolvedValueOnce(null as any)
    await expect(deleteConversation(GUID)).resolves.toEqual({ error: 'unauthorized' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('returns invalid for a malformed id without touching the database', async () => {
    await expect(deleteConversation('conv-1')).resolves.toEqual({ error: 'invalid' })
    await expect(deleteConversation(undefined as unknown as string)).resolves.toEqual({
      error: 'invalid',
    })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("returns not_found when no row matches, which is also another user's conversation", async () => {
    mockReturning.mockResolvedValueOnce([])
    await expect(deleteConversation(GUID)).resolves.toEqual({ error: 'not_found' })
  })
})

// ── setConversationTitle ──────────────────────────────────────────────────────
describe('setConversationTitle', () => {
  const GUID = '5b1e7c2a-9f4d-4e3b-8a6c-1d2f3e4a5b6c'

  beforeEach(() => {
    vi.clearAllMocks()
    mockUpdateWhere.mockResolvedValue(undefined)
  })

  it('writes title when currently null', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: GUID, userId: 'user-1', title: null }])
    await setConversationTitle(GUID, 'My planning session')
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'My planning session' }),
    )
  })

  // #266: the unset-title check is the UPDATE's own, so a title written between
  // a read and the write (the chat route's, #237) is never replaced.
  it('binds the write to the id, the session user and a still unset title', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: GUID, userId: 'user-1', title: null }])
    await setConversationTitle(GUID, 'My planning session')
    const [target] = mockUpdateWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(target)
    expect(sql).toBe(
      '("conversations"."id" = $1 and "conversations"."user_id" = $2' +
        ' and "conversations"."title" is null)',
    )
    expect(params).toEqual([GUID, 'user-1'])
  })

  it('stores the title trimmed', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: GUID, userId: 'user-1', title: null }])
    await setConversationTitle(GUID, '  My planning session \n')
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'My planning session' }),
    )
  })

  it('takes a title of exactly the automatic title length', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: GUID, userId: 'user-1', title: null }])
    const longest = 'a'.repeat(CONVERSATION_TITLE_MAX_LENGTH)
    await setConversationTitle(GUID, longest)
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ title: longest }))
  })

  // #266: a client-callable endpoint, so its input is checked before any read.
  it.each([
    ['an id that is no uuid', 'conv-1', 'Title'],
    ['an id that is no string', 42, 'Title'],
    ['an empty title', GUID, ''],
    ['a title of whitespace alone', GUID, '   \n'],
    ['a title longer than an automatic one', GUID, 'a'.repeat(CONVERSATION_TITLE_MAX_LENGTH + 1)],
    ['a title that is no string', GUID, { title: 'x' }],
  ])('reads, writes and revalidates nothing for %s', async (_case, id, title) => {
    await expect(
      setConversationTitle(id as unknown as string, title as unknown as string),
    ).resolves.toBeUndefined()
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePathMock).not.toHaveBeenCalled()
  })

  // #251: the list on /reflections must not keep reading "Untitled" until a reload.
  it('revalidates the Reflections list once the title is written', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: GUID, userId: 'user-1', title: null }])
    await setConversationTitle(GUID, 'My planning session')
    expect(revalidatePathMock).toHaveBeenCalledWith('/reflections')
    expect(mockUpdateWhere.mock.invocationCallOrder[0]).toBeLessThan(
      revalidatePathMock.mock.invocationCallOrder[0]!,
    )
  })

  // #237: the chat route titles a conversation at the end of its turn, so the
  // client's call usually finds the title set and must still refresh the list.
  it('revalidates the Reflections list when the route titled it first', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: GUID, userId: 'user-1', title: 'Existing title' }])
    await setConversationTitle(GUID, 'New title')
    expect(revalidatePathMock).toHaveBeenCalledExactlyOnceWith('/reflections')
  })

  it('throws Unauthorized if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(auth).mockResolvedValueOnce(null as any)
    await expect(setConversationTitle(GUID, 'Title')).rejects.toThrow('Unauthorized')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('throws Forbidden if user does not own conversation', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: GUID, userId: 'other-user', title: null }])
    await expect(setConversationTitle(GUID, 'Title')).rejects.toThrow('Forbidden')
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePathMock).not.toHaveBeenCalled()
  })

  it('is a no-op if conversation does not exist', async () => {
    mockSelectWhere.mockResolvedValueOnce([])
    await setConversationTitle(GUID, 'Title')
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePathMock).not.toHaveBeenCalled()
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

// ── getLatestConversation ─────────────────────────────────────────────────────
describe('getLatestConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getChatTurnInFlight).mockResolvedValue(null)
    vi.mocked(getNewestTurn).mockResolvedValue(undefined)
  })

  it('returns newest non-expired conversation', async () => {
    mockDbSelectReturning([{ id: 'c1', title: 'Newest', model: 'sonnet' }])
    await expect(getLatestConversation()).resolves.toEqual({
      id: 'c1',
      title: 'Newest',
      model: 'sonnet',
      replyPending: false,
    })
  })

  it('returns null when none, and reads no turn', async () => {
    mockDbSelectReturning([])
    await expect(getLatestConversation()).resolves.toBeNull()
    expect(getChatTurnInFlight).not.toHaveBeenCalled()
    expect(getNewestTurn).not.toHaveBeenCalled()
  })

  // cybond-specs#5: a walk-through is opened from its session page. The popup
  // stays on the person's ordinary chat.
  it('never picks a walk-through', async () => {
    mockDbSelectReturning([])
    await getLatestConversation()
    const [condition] = mockSelectWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(condition)
    expect(sql).toContain('"conversations"."user_id" = $1')
    expect(sql).toContain(
      'and not exists (select 1 from messages marker' +
        ' where marker.conversation_id = conversations.id and marker.role = $3)',
    )
    expect(params).toEqual(['user-1', expect.any(String), 'session'])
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

  // #899, #872: the popup opens on the latest conversation, so a reload while
  // Cy is still replying must show the reply pending there too, by the same
  // rule and turn-lock signal as /chat/[conversationId] (cybond-specs#48).
  describe('replyPending (#899, #872)', () => {
    const LATEST = { id: 'c1', title: 'Newest', model: 'sonnet' } as const

    beforeEach(() => {
      mockDbSelectReturning([LATEST])
    })

    it("is pending while this conversation's turn runs and its newest row is the user's", async () => {
      vi.mocked(getChatTurnInFlight).mockResolvedValue('c1')
      vi.mocked(getNewestTurn).mockResolvedValue({ role: 'user' })
      await expect(getLatestConversation()).resolves.toEqual({ ...LATEST, replyPending: true })
      // Owner-bound: the session's user, never a caller value.
      expect(getChatTurnInFlight).toHaveBeenCalledWith('user-1')
      expect(getNewestTurn).toHaveBeenCalledWith('user-1', 'c1')
    })

    // As on the chat page: a turn that ends between the two reads then shows
    // its reply, never a lone user turn read as not pending.
    it('reads the lock before the newest turn', async () => {
      vi.mocked(getChatTurnInFlight).mockResolvedValue('c1')
      vi.mocked(getNewestTurn).mockResolvedValue({ role: 'user' })
      await getLatestConversation()
      expect(vi.mocked(getChatTurnInFlight).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(getNewestTurn).mock.invocationCallOrder[0]!,
      )
    })

    it('is not pending once the reply has landed', async () => {
      vi.mocked(getChatTurnInFlight).mockResolvedValue('c1')
      vi.mocked(getNewestTurn).mockResolvedValue({ role: 'assistant' })
      await expect(getLatestConversation()).resolves.toMatchObject({ replyPending: false })
    })

    // A refused, failed or cut turn stores no reply, but its end frees the lock.
    it('is not pending once the turn has ended with no reply', async () => {
      vi.mocked(getNewestTurn).mockResolvedValue({ role: 'user' })
      await expect(getLatestConversation()).resolves.toMatchObject({ replyPending: false })
    })

    it('is not pending when the turn in flight is in another conversation', async () => {
      vi.mocked(getChatTurnInFlight).mockResolvedValue('c2')
      vi.mocked(getNewestTurn).mockResolvedValue({ role: 'user' })
      await expect(getLatestConversation()).resolves.toMatchObject({ replyPending: false })
    })

    // A Retry stores no second user row: the question, or the marker of a cut
    // turn, stays the newest row, however old, while the Retry runs (#898).
    it.each(['user', 'cut_off'])(
      'is pending while a Retry runs over an old %s row',
      async (role) => {
        vi.mocked(getChatTurnInFlight).mockResolvedValue('c1')
        vi.mocked(getNewestTurn).mockResolvedValue({ role })
        await expect(getLatestConversation()).resolves.toMatchObject({ replyPending: true })
      },
    )
  })
})

// ── getReplyPendingAction ─────────────────────────────────────────────────────
// #899, #872: what the popup polls while it waits for a reply.
describe('getReplyPendingAction (#899, #872)', () => {
  const CONVERSATION_ID = '123e4567-e89b-42d3-a456-426614174000'

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getChatTurnInFlight).mockResolvedValue(CONVERSATION_ID)
    vi.mocked(getNewestTurn).mockResolvedValue({ role: 'user' })
  })

  it("is pending while the caller's turn runs here and the newest row is the user's", async () => {
    await expect(getReplyPendingAction(CONVERSATION_ID)).resolves.toBe(true)
    expect(getChatTurnInFlight).toHaveBeenCalledWith('user-1')
    expect(getNewestTurn).toHaveBeenCalledWith('user-1', CONVERSATION_ID)
    expect(vi.mocked(getChatTurnInFlight).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(getNewestTurn).mock.invocationCallOrder[0]!,
    )
  })

  it('is not pending once the reply has landed', async () => {
    vi.mocked(getNewestTurn).mockResolvedValue({ role: 'assistant' })
    await expect(getReplyPendingAction(CONVERSATION_ID)).resolves.toBe(false)
  })

  it('is not pending once the turn has ended', async () => {
    vi.mocked(getChatTurnInFlight).mockResolvedValue(null)
    await expect(getReplyPendingAction(CONVERSATION_ID)).resolves.toBe(false)
  })

  it('reads nothing for an id that is no uuid, and is not pending', async () => {
    await expect(getReplyPendingAction('not-a-uuid')).resolves.toBe(false)
    expect(getChatTurnInFlight).not.toHaveBeenCalled()
    expect(getNewestTurn).not.toHaveBeenCalled()
  })

  it('throws Unauthorized, reading nothing, if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(getReplyPendingAction(CONVERSATION_ID)).rejects.toThrow('Unauthorized')
    expect(getChatTurnInFlight).not.toHaveBeenCalled()
    expect(getNewestTurn).not.toHaveBeenCalled()
  })

  it('takes the conversation only: identity comes from the session', () => {
    expect(getReplyPendingAction).toHaveLength(1)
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
