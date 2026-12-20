import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// #871: a chat reply's row and its charge against a real Postgres, through
// the neon-http batch the route sends (docs/agents/testing-and-qa.md,
// "Postgres integration tests"). Written apart, a reloaded page could read the
// reply before its charge, and a charge that failed left a stored reply no
// Retry would ever charge. Only server-only is mocked.

vi.mock('server-only', () => ({}))

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { conversations, messages, tokenLedger, users } from '@/db/schema'
import { getTokenBalance, storeChargedReply, type ChargedReply } from '@/server/queries/tokens'
import { getNewestTurnAndBalance } from '@/server/queries/chat-turns'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, recordSql, restoreFetch } from './support/race'

const OWNER = '4c000000-0000-4000-8000-00000000004c'
// No users row: a usage row for it breaks token_ledger's foreign key.
const NO_SUCH_USER = '4d000000-0000-4000-8000-00000000004d'
// Another user, with a conversation and a balance of their own.
const OTHER = '4e000000-0000-4000-8000-00000000004e'
const GRANT = 100
const TOKENS = 1_280
const CREDITS = 2
const TEXT = 'Here is your week.'

let conversationId = ''

interface ReplyRow {
  readonly id: string
  readonly content: unknown
}

async function replyRows(): Promise<readonly ReplyRow[]> {
  return db
    .select({ id: messages.id, content: messages.content })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
}

function newReply(content: string): ChargedReply {
  return { conversationId, content, replyId: randomUUID(), chargeId: randomUUID() }
}

describe('storeChargedReply on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values({ id: OWNER, email: 'reply-charge-owner@example.com' })
  })

  beforeEach(async () => {
    await db.delete(tokenLedger).where(eq(tokenLedger.userId, OWNER))
    await db.insert(tokenLedger).values({ userId: OWNER, type: 'monthly_grant', amount: GRANT })
    conversationId = randomUUID()
    await db.insert(conversations).values({ id: conversationId, userId: OWNER })
  })

  it('stores the reply and charges it together', async () => {
    const reply = newReply(TEXT)
    await storeChargedReply(OWNER, TOKENS, reply)
    expect(await replyRows()).toEqual([{ id: reply.replyId, content: TEXT }])
    expect(await getTokenBalance(OWNER)).toBe(GRANT - CREDITS)
  })

  it('stores no reply when its charge cannot be written', async () => {
    await expect(storeChargedReply(NO_SUCH_USER, TOKENS, newReply(TEXT))).rejects.toThrow()
    expect(await replyRows()).toEqual([])
  })

  // The route's fallback (#886) repeats the write with an empty reply when the
  // first one threw; a first write that landed though its answer was lost
  // must not be charged twice.
  it('a repeat under the same ids stores and charges nothing more', async () => {
    const reply = newReply(TEXT)
    await storeChargedReply(OWNER, TOKENS, reply)
    await storeChargedReply(OWNER, TOKENS, { ...reply, content: '' })
    expect(await replyRows()).toEqual([{ id: reply.replyId, content: TEXT }])
    expect(await getTokenBalance(OWNER)).toBe(GRANT - CREDITS)
  })
})

// #871 review: the chat page reads the newest turn and the balance together
// after a reload mid-reply. One statement, so one snapshot: a reply and its
// charge are seen together or not at all, never the reply on the balance from
// before its charge.
describe('the reload read of the newest turn and the balance on Postgres', () => {
  let asked: Date

  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values({ id: OWNER, email: 'reply-charge-owner@example.com' })
  })

  beforeEach(async () => {
    await db.delete(tokenLedger).where(eq(tokenLedger.userId, OWNER))
    await db.insert(tokenLedger).values({ userId: OWNER, type: 'monthly_grant', amount: GRANT })
    conversationId = randomUUID()
    await db.insert(conversations).values({ id: conversationId, userId: OWNER })
    const [turn] = await db
      .insert(messages)
      .values({ conversationId, role: 'user', content: 'Plan my week' })
      .returning({ createdAt: messages.createdAt })
    asked = turn!.createdAt
  })

  afterEach(() => restoreFetch())

  it('is one statement, which sees the reply and its charge once both landed', async () => {
    await storeChargedReply(OWNER, TOKENS, newReply(TEXT))
    const sent = recordSql()
    const read = await getNewestTurnAndBalance(OWNER, conversationId)
    expect(sent).toHaveLength(1)
    expect(read).toEqual({
      newestTurn: { role: 'assistant', createdAt: expect.any(Date) },
      tokenBalance: GRANT - CREDITS,
    })
  })

  it('a read just before the charge sees neither the reply nor its charge', async () => {
    let seen: unknown
    const ran = justBefore('insert into "token_ledger"', async () => {
      seen = await getNewestTurnAndBalance(OWNER, conversationId)
    })
    await storeChargedReply(OWNER, TOKENS, newReply(TEXT))
    expect(ran()).toBe(true)
    expect(seen).toEqual({ newestTurn: { role: 'user', createdAt: asked }, tokenBalance: GRANT })
    expect(await getNewestTurnAndBalance(OWNER, conversationId)).toEqual({
      newestTurn: { role: 'assistant', createdAt: expect.any(Date) },
      tokenBalance: GRANT - CREDITS,
    })
  })

  it('another user’s conversation has no newest turn; the balance is the caller’s own', async () => {
    const theirs = randomUUID()
    await db.insert(users).values({ id: OTHER, email: 'reply-charge-other@example.com' })
    await db.insert(conversations).values({ id: theirs, userId: OTHER })
    await db.insert(messages).values({ conversationId: theirs, role: 'user', content: 'Hi' })
    await db.insert(tokenLedger).values({ userId: OTHER, type: 'monthly_grant', amount: GRANT })
    expect(await getNewestTurnAndBalance(OWNER, theirs)).toEqual({
      newestTurn: undefined,
      tokenBalance: GRANT,
    })
  })
})
