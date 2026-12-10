import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The chat Retry check (#334, #353) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"): whether the
// newest stored row of the caller's own live conversation is a user turn with
// exactly the resent text. The scoping and the ordering are the SQL's, so
// nothing but server-only is mocked.

vi.mock('server-only', () => ({}))

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { conversations, messages, users } from '@/db/schema'
import { isStoredTrailingUserTurn } from '@/server/queries/chat-turns'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '4a000000-0000-4000-8000-00000000004a'
const OTHER = '4b000000-0000-4000-8000-00000000004b'
const TEXT = 'Plan my week'
const SECOND_MS = 1_000
const BASE = Date.UTC(2026, 11, 1, 9)

let conversationId = ''

async function newConversation(userId: string): Promise<string> {
  const id = randomUUID()
  await db.insert(conversations).values({ id, userId })
  return id
}

/** Rows stored a second apart, oldest first, so created_at orders them. */
async function storeRows(
  id: string,
  rows: ReadonlyArray<readonly ['user' | 'assistant', unknown]>,
): Promise<void> {
  await db.insert(messages).values(
    rows.map(([role, content], index) => ({
      conversationId: id,
      role,
      content,
      createdAt: new Date(BASE + index * SECOND_MS),
    })),
  )
}

describe('isStoredTrailingUserTurn on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values([
      { id: OWNER, email: 'chat-turns-owner@example.com' },
      { id: OTHER, email: 'chat-turns-other@example.com' },
    ])
  })

  beforeEach(async () => {
    conversationId = await newConversation(OWNER)
  })

  it('true when the newest row is the same user turn', async () => {
    await storeRows(conversationId, [
      ['user', 'Hello'],
      ['assistant', 'Hi there.'],
      ['user', TEXT],
    ])
    expect(await isStoredTrailingUserTurn(OWNER, conversationId, TEXT)).toBe(true)
  })

  it('false when the newest row is an assistant reply, though an older user row matches', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      ['assistant', 'Here is your plan.'],
    ])
    expect(await isStoredTrailingUserTurn(OWNER, conversationId, TEXT)).toBe(false)
  })

  it('reads the newest row by created_at, not by insert order', async () => {
    await db.insert(messages).values([
      { conversationId, role: 'user', content: TEXT, createdAt: new Date(BASE + SECOND_MS) },
      { conversationId, role: 'assistant', content: 'Later reply', createdAt: new Date(BASE) },
    ])
    expect(await isStoredTrailingUserTurn(OWNER, conversationId, TEXT)).toBe(true)
  })

  it('false for different text, or a structured row with the same text', async () => {
    await storeRows(conversationId, [['user', 'Plan my month']])
    expect(await isStoredTrailingUserTurn(OWNER, conversationId, TEXT)).toBe(false)
    const structured = await newConversation(OWNER)
    await storeRows(structured, [['user', [{ type: 'text', text: TEXT }]]])
    expect(await isStoredTrailingUserTurn(OWNER, structured, TEXT)).toBe(false)
  })

  it('false for an empty conversation', async () => {
    expect(await isStoredTrailingUserTurn(OWNER, conversationId, TEXT)).toBe(false)
  })

  it("false for another user's conversation, even with the same trailing turn", async () => {
    const foreign = await newConversation(OTHER)
    await storeRows(foreign, [['user', TEXT]])
    expect(await isStoredTrailingUserTurn(OWNER, foreign, TEXT)).toBe(false)
    expect(await isStoredTrailingUserTurn(OTHER, foreign, TEXT)).toBe(true)
  })

  it("reads only this conversation's rows, not the user's newest row elsewhere", async () => {
    const elsewhere = await newConversation(OWNER)
    await storeRows(conversationId, [['assistant', 'Here is your plan.']])
    await storeRows(elsewhere, [['user', TEXT]])
    await db
      .update(messages)
      .set({ createdAt: new Date(BASE + SECOND_MS) })
      .where(eq(messages.conversationId, elsewhere))
    expect(await isStoredTrailingUserTurn(OWNER, conversationId, TEXT)).toBe(false)
  })

  it('false for a soft-deleted conversation', async () => {
    await storeRows(conversationId, [['user', TEXT]])
    await db
      .update(conversations)
      .set({ deletedAt: new Date() })
      .where(eq(conversations.id, conversationId))
    expect(await isStoredTrailingUserTurn(OWNER, conversationId, TEXT)).toBe(false)
  })
})
