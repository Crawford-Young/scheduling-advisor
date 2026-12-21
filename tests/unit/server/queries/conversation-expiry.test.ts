import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// #680: the chat route bumps a conversation's expiry with the userId it
// already resolved, so nothing re-derives identity inside after(). The helper
// is a plain server module: owner-bound by its argument, never by auth().

// ── DB mock ───────────────────────────────────────────────────────────────────
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn(() => ({ where: mockUpdateWhere })))
const mockUpdate = vi.hoisted(() => vi.fn(() => ({ set: mockUpdateSet })))
const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({ db: { update: mockUpdate, select: mockSelect } }))
const authMock = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ auth: authMock }))

import { conversations } from '@/db/schema'
import {
  CONVERSATION_TTL_DAYS,
  bumpConversationExpiryForUser,
  conversationExpiryFromNow,
} from '@/server/queries/conversation-expiry'

const NOW = new Date('2026-06-10T12:00:00.000Z')
const TITLE = 'Plan my week'
const EXPECTED_EXPIRY = new Date('2026-07-10T12:00:00.000Z')

function whereQuery(): { readonly sql: string; readonly params: unknown[] } {
  const condition = (mockUpdateWhere.mock.calls[0] as unknown as [SQL])[0]
  return new PgDialect().sqlToQuery(condition)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  mockUpdateWhere.mockResolvedValue({ rowCount: 1 })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('conversationExpiryFromNow', () => {
  it('is thirty days after now', () => {
    expect(CONVERSATION_TTL_DAYS).toBe(30)
    expect(conversationExpiryFromNow()).toEqual(EXPECTED_EXPIRY)
  })
})

describe('bumpConversationExpiryForUser', () => {
  it('sets expiresAt thirty days out and stamps updatedAt', async () => {
    await bumpConversationExpiryForUser('user-1', 'conv-1', TITLE)

    expect(mockUpdate).toHaveBeenCalledExactlyOnceWith(conversations)
    expect(mockUpdateSet).toHaveBeenCalledOnce()
    const [set] = mockUpdateSet.mock.calls[0] as unknown as [
      { readonly expiresAt: Date; readonly updatedAt: SQL },
    ]
    expect(set.expiresAt).toEqual(EXPECTED_EXPIRY)
    // #48: the database clock, as messages.created_at uses, so a turn that ends
    // within ms of its user row never reads as still pending under clock skew.
    expect(new PgDialect().sqlToQuery(set.updatedAt).sql).toBe('now()')
  })

  // #237: a chat left while its first reply streams never runs the client's
  // title save, so every end of a turn titles an untitled conversation, in the
  // same statement, and never replaces a title it already has.
  it('titles an untitled conversation and keeps a title it has', async () => {
    await bumpConversationExpiryForUser('user-1', 'conv-1', TITLE)

    const [set] = mockUpdateSet.mock.calls[0] as unknown as [{ readonly title: SQL }]
    const { sql, params } = new PgDialect().sqlToQuery(set.title)
    expect(sql).toBe('coalesce("conversations"."title", $1)')
    expect(params).toEqual([TITLE])
  })

  it('binds the update to the conversation AND its owner', async () => {
    await bumpConversationExpiryForUser('user-1', 'conv-1', TITLE)

    const { sql, params } = whereQuery()
    expect(sql).toBe('("conversations"."id" = $1 and "conversations"."user_id" = $2)')
    expect(params).toEqual(['conv-1', 'user-1'])
  })

  it('binds whichever userId the caller passes, not a fixed one', async () => {
    await bumpConversationExpiryForUser('user-2', 'conv-9', TITLE)

    expect(whereQuery().params).toEqual(['conv-9', 'user-2'])
  })

  it('is silent when the conversation belongs to someone else (no row matches)', async () => {
    mockUpdateWhere.mockResolvedValueOnce({ rowCount: 0 })

    await expect(
      bumpConversationExpiryForUser('intruder', 'conv-1', TITLE),
    ).resolves.toBeUndefined()
    expect(whereQuery().params).toEqual(['conv-1', 'intruder'])
  })

  it('is silent when the conversation does not exist', async () => {
    mockUpdateWhere.mockResolvedValueOnce({ rowCount: 0 })

    await expect(bumpConversationExpiryForUser('user-1', 'missing', TITLE)).resolves.toBeUndefined()
  })

  it('never calls auth() and never reads before writing (one statement)', async () => {
    await bumpConversationExpiryForUser('user-1', 'conv-1', TITLE)

    expect(authMock).not.toHaveBeenCalled()
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledOnce()
  })
})
