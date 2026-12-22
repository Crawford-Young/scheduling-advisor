import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── DB mock ───────────────────────────────────────────────────────────────────
const mockConvLimit = vi.hoisted(() => vi.fn())
const mockConvOrderBy = vi.hoisted(() => vi.fn(() => ({ limit: mockConvLimit })))
const mockConvWhere = vi.hoisted(() => vi.fn(() => ({ orderBy: mockConvOrderBy })))
const mockConvFrom = vi.hoisted(() => vi.fn(() => ({ where: mockConvWhere })))

const mockMsgLimit = vi.hoisted(() => vi.fn())
const mockMsgOrderBy = vi.hoisted(() => vi.fn(() => ({ limit: mockMsgLimit })))
const mockMsgWhere = vi.hoisted(() => vi.fn(() => ({ orderBy: mockMsgOrderBy })))
const mockMsgFrom = vi.hoisted(() => vi.fn(() => ({ where: mockMsgWhere })))

// Alternate between conversations query and messages query on each select() call
const selectCallIndex = vi.hoisted(() => ({ value: 0 }))
const mockSelect = vi.hoisted(() =>
  vi.fn(() => {
    const isConvQuery = selectCallIndex.value % 2 === 0
    selectCallIndex.value++
    return { from: isConvQuery ? mockConvFrom : mockMsgFrom }
  }),
)

vi.mock('@/db', () => ({
  db: { select: mockSelect },
}))
vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-1' } }),
}))

import { listConversations, listConversationTitles } from '@/server/queries/conversations'

const makeConv = (overrides: Record<string, unknown> = {}) => ({
  id: 'conv-1',
  userId: 'user-1',
  type: 'general' as const,
  model: 'sonnet' as const,
  title: 'Planning session',
  deletedAt: null,
  expiresAt: new Date(Date.now() + 86400000),
  createdAt: new Date('2026-06-01'),
  updatedAt: new Date('2026-06-01'),
  ...overrides,
})

describe('listConversations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    selectCallIndex.value = 0
    mockConvLimit.mockResolvedValue([makeConv()])
    mockMsgLimit.mockResolvedValue([])
  })

  it('returns conversations for the current user', async () => {
    const result = await listConversations()
    expect(result).toHaveLength(1)
    expect(result[0]!.id).toBe('conv-1')
    expect(result[0]!.type).toBe('general')
    expect(result[0]!.title).toBe('Planning session')
  })

  it("reads only the session user's live rows with a message: not deleted, not expired, not empty", async () => {
    const before = Date.now()
    await listConversations()
    const [condition] = mockConvWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(condition)
    expect(sql).toBe(
      '("conversations"."user_id" = $1 and "conversations"."deleted_at" is null' +
        ' and "conversations"."expires_at" > $2' +
        // An opened but never used chat stays off the list (no "Untitled" row).
        ' and exists (select 1 from "messages"' +
        ' where "messages"."conversation_id" = "conversations"."id"))',
    )
    expect(params[0]).toBe('user-1')
    // The expiry cut-off is "now", sent as the column's ISO string.
    expect(Date.parse(String(params[1]))).toBeGreaterThanOrEqual(before)
  })

  it('includes the model tier', async () => {
    mockConvLimit.mockResolvedValueOnce([makeConv({ model: 'opus' })])
    const result = await listConversations()
    expect(result[0]!.model).toBe('opus')
  })

  it('includes lastMessagePreview from last message content', async () => {
    mockMsgLimit.mockResolvedValueOnce([{ content: 'Hello from the AI', role: 'assistant' }])
    const result = await listConversations()
    expect(result[0]!.lastMessagePreview).toBe('Hello from the AI')
  })

  it('truncates lastMessagePreview to 80 chars', async () => {
    mockMsgLimit.mockResolvedValueOnce([{ content: 'A'.repeat(120), role: 'user' }])
    const result = await listConversations()
    expect(result[0]!.lastMessagePreview).toHaveLength(80)
  })

  // cybond-specs#48: a charged tool-only turn stores an empty reply row; the
  // preview reads past it to the question it answered.
  it('reads past an empty reply row to the message before it', async () => {
    mockMsgLimit.mockResolvedValueOnce([
      { content: '', role: 'assistant' },
      { content: 'Show my balance', role: 'user' },
    ])
    const result = await listConversations()
    expect(result[0]!.lastMessagePreview).toBe('Show my balance')
  })

  // cybond-specs#50: the hidden confirm signal is no message either, even when
  // its turn failed or only called a tool and it is still the newest text.
  it('reads past the hidden confirm signal to the message before it', async () => {
    mockMsgLimit.mockResolvedValueOnce([
      { content: '[CONFIRMED] Standup', role: 'user' },
      { content: '', role: 'assistant' },
      { content: 'Add a standup', role: 'user' },
    ])
    const result = await listConversations()
    expect(result[0]!.lastMessagePreview).toBe('Add a standup')
    expect(mockMsgLimit).toHaveBeenCalledWith(3)
  })

  // #894: a cut-off marker is no message; the preview reads the conversation's
  // own newest rows past it, in SQL.
  it('reads its preview from the conversation’s own rows, past any cut-off marker', async () => {
    await listConversations()
    const [condition] = mockMsgWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(condition)
    expect(sql).toBe('("messages"."conversation_id" = $1 and "messages"."role" <> $2)')
    expect(params).toEqual(['conv-1', 'cut_off'])
  })

  it('returns empty string preview when no messages', async () => {
    mockMsgLimit.mockResolvedValueOnce([])
    const result = await listConversations()
    expect(result[0]!.lastMessagePreview).toBe('')
  })

  it('returns empty array when no conversations', async () => {
    mockConvLimit.mockResolvedValueOnce([])
    const result = await listConversations()
    expect(result).toEqual([])
  })

  it('throws Unauthorized if unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(listConversations()).rejects.toThrow('Unauthorized')
  })

  it('handles non-string message content gracefully', async () => {
    mockMsgLimit.mockResolvedValueOnce([
      { content: { type: 'text', text: 'hello' }, role: 'assistant' },
    ])
    const result = await listConversations()
    expect(result[0]!.lastMessagePreview).toBe('')
  })

  it('handles null message content gracefully', async () => {
    mockMsgLimit.mockResolvedValueOnce([{ content: null, role: 'assistant' }])
    const result = await listConversations()
    expect(result[0]!.lastMessagePreview).toBe('')
  })
})

// #801: the /chat conversation list. Titles only: no preview, so one query.
describe('listConversationTitles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    selectCallIndex.value = 0
    mockConvLimit.mockResolvedValue([
      { id: 'conv-2', title: null },
      { id: 'conv-1', title: 'Planning session' },
    ])
  })

  it('returns the id and title of each listed conversation, in one query', async () => {
    const result = await listConversationTitles('user-7')
    expect(result).toEqual([
      { id: 'conv-2', title: null },
      { id: 'conv-1', title: 'Planning session' },
    ])
    expect(mockSelect).toHaveBeenCalledTimes(1)
    expect(mockConvLimit).toHaveBeenCalledWith(50)
  })

  it('reads the same rows as the Reflections list, for the given user', async () => {
    await listConversationTitles('user-7')
    const [condition] = mockConvWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(condition)
    expect(sql).toBe(
      '("conversations"."user_id" = $1 and "conversations"."deleted_at" is null' +
        ' and "conversations"."expires_at" > $2' +
        ' and exists (select 1 from "messages"' +
        ' where "messages"."conversation_id" = "conversations"."id"))',
    )
    expect(params[0]).toBe('user-7')
  })

  it('orders the newest first', async () => {
    await listConversationTitles('user-7')
    const [order] = mockConvOrderBy.mock.calls[0] as unknown as [SQL]
    expect(new PgDialect().sqlToQuery(order).sql).toBe('"conversations"."updated_at" desc')
  })
})
