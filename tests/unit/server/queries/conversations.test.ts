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

import { MAX_API_CHATS } from '@/lib/api-v1/contract'
import {
  LISTED_CONVERSATIONS,
  listConversations,
  listConversationTitles,
  listUsedConversations,
} from '@/server/queries/conversations'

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
        ' where "messages"."conversation_id" = "conversations"."id"' +
        // Nor does a walk-through nobody has said anything in (cybond-specs#5).
        ' and "messages"."role" <> $3))',
    )
    expect(params[0]).toBe('user-1')
    expect(params[2]).toBe('session')
    // The expiry cut-off is "now", sent as the column's ISO string.
    expect(Date.parse(String(params[1]))).toBeGreaterThanOrEqual(before)
  })

  it('tells a walk-through from a day check-in', async () => {
    mockConvLimit.mockResolvedValueOnce([
      makeConv({ type: 'check_in', walkThrough: true }),
      makeConv({ type: 'check_in', walkThrough: false }),
    ])
    // One read of the chats, then one preview read for each.
    mockSelect.mockReturnValueOnce({ from: mockConvFrom } as never)
    mockSelect.mockReturnValueOnce({ from: mockMsgFrom } as never)
    mockSelect.mockReturnValueOnce({ from: mockMsgFrom } as never)
    const result = await listConversations()
    expect(result.map((row) => row.walkThrough)).toEqual([true, false])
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

  // cybond-specs#48, #50, #52, #5: empty reply rows, cut-off and session markers and the card
  // signal lines (the hidden confirm signal, a denial) are not what a preview
  // should show, however many are newest, so the query leaves them out and
  // takes the one newest row left.
  it('reads its preview as the newest row of its own that a person saw, in SQL', async () => {
    await listConversations()
    const [condition] = mockMsgWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(condition)
    const text = `coalesce("messages"."content" #>> '{}', '')`
    expect(sql).toBe(
      '("messages"."conversation_id" = $1 and "messages"."role" not in ($2, $3)' +
        ` and ${text} <> ''` +
        ` and not ("messages"."role" = 'user'` +
        ` and (starts_with(${text}, $4) or ${text} = $5 or starts_with(${text}, $6))))`,
    )
    expect(params).toEqual(['conv-1', 'cut_off', 'session', '[CONFIRMED] ', '[DENY]', '[DENY] '])
    expect(mockMsgLimit).toHaveBeenCalledWith(1)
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

// A reply that stored a card reads "Proposed: …". The preview reads it as the
// transcript does, from one more query for the whole list.
describe('listConversations preview of a card', () => {
  const DELETE = 'Delete Standup · 2027-01-05'
  const reply = (id: string) => ({ id, role: 'assistant', content: `Proposed: ${DELETE}` })
  const saved = (conversationId: string) => ({
    id: `${conversationId}-saved`,
    conversationId,
    role: 'user',
    content: `[CONFIRMED] ${DELETE}`,
  })
  const linesOrderBy = vi.fn()
  const linesWhere = vi.fn<(condition: SQL) => { orderBy: typeof linesOrderBy }>(() => ({
    orderBy: linesOrderBy,
  }))

  /** A list of two chats whose newest rows are `newest`, then the card lines read. */
  function listing(newest: readonly object[], lines: readonly object[]): void {
    mockConvLimit.mockResolvedValueOnce([makeConv(), makeConv({ id: 'conv-2' })])
    newest.forEach((row) => mockMsgLimit.mockResolvedValueOnce([row]))
    linesOrderBy.mockResolvedValueOnce(lines)
    for (const from of [mockConvFrom, mockMsgFrom, mockMsgFrom]) {
      mockSelect.mockReturnValueOnce({ from } as never)
    }
    mockSelect.mockReturnValueOnce({ from: () => ({ where: linesWhere }) } as never)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockSelect.mockReset()
    selectCallIndex.value = 0
    mockSelect.mockImplementation(() => {
      const isConvQuery = selectCallIndex.value % 2 === 0
      selectCallIndex.value++
      return { from: isConvQuery ? mockConvFrom : mockMsgFrom }
    })
  })

  it('reads a saved card as done and an unsaved one as proposed, in one query for both', async () => {
    listing(
      [reply('a'), reply('b')],
      [
        { ...reply('a'), conversationId: 'conv-1' },
        saved('conv-1'),
        { ...reply('b'), conversationId: 'conv-2' },
      ],
    )
    const result = await listConversations()
    expect(result.map((row) => row.lastMessagePreview)).toEqual([
      `Confirmed: ${DELETE}`,
      `Proposed: ${DELETE}`,
    ])
    expect(mockSelect).toHaveBeenCalledTimes(4)
    const [condition] = linesWhere.mock.calls[0]!
    const { params } = new PgDialect().sqlToQuery(condition)
    expect(params).toEqual(expect.arrayContaining(['conv-1', 'conv-2', 'Proposed: ']))
  })

  it('reads no card lines when no preview holds a proposal', async () => {
    mockConvLimit.mockResolvedValueOnce([makeConv()])
    mockMsgLimit.mockResolvedValueOnce([{ id: 'a', role: 'user', content: 'Proposed: a walk' }])
    await listConversations()
    expect(mockSelect).toHaveBeenCalledTimes(2)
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

  it('hands the phone app the same rows with the time of last use, as many as its contract allows', async () => {
    const used = { id: 'conv-1', title: 'Planning session', updatedAt: new Date('2026-01-05') }
    mockConvLimit.mockResolvedValue([used])

    expect(await listUsedConversations('user-7')).toEqual([used])
    expect(LISTED_CONVERSATIONS).toBe(MAX_API_CHATS)
  })

  it('reads the same rows as the Reflections list, for the given user', async () => {
    await listConversationTitles('user-7')
    const [condition] = mockConvWhere.mock.calls[0] as unknown as [SQL]
    const { sql, params } = new PgDialect().sqlToQuery(condition)
    expect(sql).toBe(
      '("conversations"."user_id" = $1 and "conversations"."deleted_at" is null' +
        ' and "conversations"."expires_at" > $2' +
        ' and exists (select 1 from "messages"' +
        ' where "messages"."conversation_id" = "conversations"."id"' +
        ' and "messages"."role" <> $3))',
    )
    expect(params[0]).toBe('user-7')
  })

  it('orders the newest first', async () => {
    await listConversationTitles('user-7')
    const [order] = mockConvOrderBy.mock.calls[0] as unknown as [SQL]
    expect(new PgDialect().sqlToQuery(order).sql).toBe('"conversations"."updated_at" desc')
  })
})
