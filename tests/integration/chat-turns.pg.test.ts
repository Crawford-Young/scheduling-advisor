import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The chat Retry check (#334, #353, cybond-specs#48) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"): whether the
// newest stored rows of the caller's own live conversation hold the resent
// user turn ('stored'), its reply ('answered'), or neither ('unstored'). The
// scoping and the ordering are the SQL's, so nothing but server-only (and the
// unused auth) is mocked.

vi.mock('server-only', () => ({}))
// getConversationMessages' own module reads auth() for its list; never called here.
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { conversations, messages, users } from '@/db/schema'
import {
  confirmedLine,
  confirmLine,
  denyLine,
  MAX_CARD_SUMMARY_LENGTH,
} from '@/lib/chat/card-signal'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { toModelTurns } from '@/lib/chat/request-parts'
import { readReplayHistory, readResentTurn, storeUserTurn } from '@/server/queries/chat-turns'
import { getConversationMessages } from '@/server/queries/conversations'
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
  rows: ReadonlyArray<readonly ['user' | 'assistant' | typeof CUT_OFF_ROLE, unknown]>,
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

describe('readResentTurn on Postgres', () => {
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

  it('stored when the newest row is the same user turn', async () => {
    await storeRows(conversationId, [
      ['user', 'Hello'],
      ['assistant', 'Hi there.'],
      ['user', TEXT],
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('stored')
  })

  it('answered when the newest row is the reply to the same user turn', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      ['assistant', 'Here is your plan.'],
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('answered')
  })

  // cybond-specs#48: a charged tool-only turn stores an empty reply row.
  it('answered when the newest row is the empty reply of a tool-only turn', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      ['assistant', ''],
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('answered')
  })

  // #885: the resent turn's own id is the stored user row's id.
  it('with its id: answered when the reply follows the user row stored under it', async () => {
    const turnId = randomUUID()
    await db.insert(messages).values([
      { id: turnId, conversationId, role: 'user', content: TEXT, createdAt: new Date(BASE) },
      {
        conversationId,
        role: 'assistant',
        content: 'Here is your plan.',
        createdAt: new Date(BASE + SECOND_MS),
      },
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT, turnId)).toBe('answered')
  })

  it('with another id: unstored when the reply follows an identical, earlier question', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      ['assistant', 'Here is your plan.'],
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT, randomUUID())).toBe('unstored')
  })

  it('unstored when the newest reply answers another question, though an older row matches', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      ['assistant', 'Here is your plan.'],
      ['user', 'Plan my month'],
      ['assistant', 'Here is your month.'],
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('unstored')
  })

  it('reads the newest row by created_at, not by insert order', async () => {
    await db.insert(messages).values([
      { conversationId, role: 'user', content: TEXT, createdAt: new Date(BASE + SECOND_MS) },
      { conversationId, role: 'assistant', content: 'Later reply', createdAt: new Date(BASE) },
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('stored')
  })

  it('unstored for different text, or a structured row with the same text', async () => {
    await storeRows(conversationId, [['user', 'Plan my month']])
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('unstored')
    const structured = await newConversation(OWNER)
    await storeRows(structured, [['user', [{ type: 'text', text: TEXT }]]])
    expect(await readResentTurn(OWNER, structured, TEXT)).toBe('unstored')
  })

  it('unstored for an empty conversation', async () => {
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('unstored')
  })

  it("unstored for another user's conversation, even with the same trailing turn", async () => {
    const foreign = await newConversation(OTHER)
    await storeRows(foreign, [['user', TEXT]])
    expect(await readResentTurn(OWNER, foreign, TEXT)).toBe('unstored')
    expect(await readResentTurn(OTHER, foreign, TEXT)).toBe('stored')
  })

  it("reads only this conversation's rows, not the user's newest row elsewhere", async () => {
    const elsewhere = await newConversation(OWNER)
    await storeRows(conversationId, [['assistant', 'Here is your plan.']])
    await storeRows(elsewhere, [['user', TEXT]])
    await db
      .update(messages)
      .set({ createdAt: new Date(BASE + SECOND_MS) })
      .where(eq(messages.conversationId, elsewhere))
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('unstored')
  })

  // #894 ruling: a turn its deadline cut short stores a cut-off marker after
  // its question. Its Retry reads past the marker and runs the turn, once.
  it('stored when cut-off markers follow the same user turn', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      [CUT_OFF_ROLE, ''],
      [CUT_OFF_ROLE, ''],
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('stored')
  })

  it('answered once a Retry answered the cut turn', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      [CUT_OFF_ROLE, ''],
      ['assistant', 'Here is your plan.'],
    ])
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('answered')
  })

  it('unstored for a soft-deleted conversation', async () => {
    await storeRows(conversationId, [['user', TEXT]])
    await db
      .update(conversations)
      .set({ deletedAt: new Date() })
      .where(eq(conversations.id, conversationId))
    expect(await readResentTurn(OWNER, conversationId, TEXT)).toBe('unstored')
  })
})

// #894 ruling: what a reload shows after a turn its deadline cut short.
describe('getConversationMessages on Postgres, after a cut-off (#894)', () => {
  beforeEach(async () => {
    conversationId = await newConversation(OWNER)
  })

  it('shows the question, then the cut-off row', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      [CUT_OFF_ROLE, ''],
    ])
    const shown = await getConversationMessages(conversationId)
    expect(shown.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: 'user', content: TEXT },
      { role: CUT_OFF_ROLE, content: '' },
    ])
  })

  it('shows no cut-off row once a Retry answered the question', async () => {
    await storeRows(conversationId, [
      ['user', TEXT],
      [CUT_OFF_ROLE, ''],
      ['assistant', 'Here is your plan.'],
    ])
    const shown = await getConversationMessages(conversationId)
    expect(shown.map(({ role }) => role)).toEqual(['user', 'assistant'])
  })
})

// #898, cybond-specs#52: the route's history read, the turns a new turn
// replays. A charged tool-only turn's empty reply row and a cut-off marker
// are no turns, so neither counts toward the window. A small window here; the
// advisor's is 30 rows cut in blocks of 15.
describe('readReplayHistory on Postgres (#898, cybond-specs#52)', () => {
  const WINDOW = { rows: 4, block: 2 }
  const TOOL_BLOCKS = [{ type: 'tool-call', toolCallId: 'c1', toolName: 'getHabits', input: {} }]

  beforeEach(async () => {
    conversationId = await newConversation(OWNER)
  })

  const replayed = async (id: string): Promise<unknown[]> =>
    (await readReplayHistory(id, WINDOW)).map(({ role, content }) => ({ role, content }))
  const firstReplayed = async (id: string): Promise<unknown> =>
    (await readReplayHistory(id, WINDOW))[0]?.content

  it('reads every turn while the turns with text fit the window, an empty reply included', async () => {
    await storeRows(conversationId, [
      ['user', 'First question'],
      ['assistant', 'First answer'],
      ['user', 'Second question'],
      ['assistant', ''],
      ['user', TEXT],
    ])
    expect(await replayed(conversationId)).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Second question' },
      { role: 'assistant', content: '' },
      { role: 'user', content: TEXT },
    ])
  })

  it('cuts whole blocks off the front once the window is full, past an empty reply', async () => {
    // Seven rows with text: the cut is ceil((7 - 4) / 2) * 2 = 4, the fifth of them.
    await storeRows(conversationId, [
      ['user', 'Q1'],
      ['assistant', 'A1'],
      ['user', 'Q2'],
      ['assistant', 'A2'],
      ['assistant', ''],
      ['user', 'Q3'],
      ['assistant', ''],
      ['assistant', 'A3'],
      ['user', 'Q4'],
    ])
    expect(await replayed(conversationId)).toEqual([
      { role: 'user', content: 'Q3' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: 'A3' },
      { role: 'user', content: 'Q4' },
    ])
  })

  // The cut moves only when a block fills, so the replayed prefix, and the
  // prompt cache on it, holds while turns are added.
  it('keeps the same first turn until another block of turns fills', async () => {
    const all = [
      ['user', 'Q1'],
      ['assistant', 'A1'],
      ['user', 'Q2'],
      ['assistant', 'A2'],
      ['user', 'Q3'],
      ['assistant', 'A3'],
      ['user', 'Q4'],
      ['assistant', 'A4'],
    ] as const
    const firsts: unknown[] = []
    for (const count of [4, 5, 6, 7, 8]) {
      const id = await newConversation(OWNER)
      await storeRows(id, all.slice(0, count))
      firsts.push(await firstReplayed(id))
    }
    expect(firsts).toEqual(['Q1', 'Q2', 'Q2', 'Q3', 'Q3'])
  })

  it('opens on the question at or before the cut, never on a reply or a card line', async () => {
    // Nine rows with text: the cut is ceil((9 - 4) / 2) * 2 = 6, the [CONFIRMED] line.
    await storeRows(conversationId, [
      ['user', 'Q1'],
      ['assistant', 'A1'],
      ['user', 'Q2'],
      ['assistant', 'A2'],
      ['user', confirmLine('Move Gym to 2027-01-06')],
      ['user', denyLine('Swim — 2027-01-05', '')],
      ['user', confirmedLine('Gym — 2027-01-06')],
      ['assistant', 'A3'],
      ['user', 'Q4'],
    ])
    expect(await firstReplayed(conversationId)).toBe('Q2')
  })

  it('opens on the first row with text when no question comes before the cut', async () => {
    await storeRows(conversationId, [
      ['user', ''],
      ['assistant', 'Orphan'],
      ['user', denyLine('', '')],
      ['assistant', 'A1'],
      ['user', 'Q1'],
      ['assistant', 'A2'],
      ['user', 'Q2'],
    ])
    expect(await firstReplayed(conversationId)).toBe('Orphan')
  })

  // The empty reply is still read inside the window: it is the reply between
  // two same-text user turns, so both replay (#396 drops a doubled turn only
  // when nothing came between).
  it('keeps an empty reply between two same-text user turns, so both replay', async () => {
    await storeRows(conversationId, [
      ['user', 'First question'],
      ['assistant', 'First answer'],
      ['user', TEXT],
      ['assistant', ''],
      ['user', TEXT],
    ])
    expect(toModelTurns(await readReplayHistory(conversationId, WINDOW))).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: `${TEXT}\n${TEXT}` },
    ])
  })

  // cybond-specs#52: a card line clips a long summary. A clip inside an emoji's
  // surrogate pair would store a lone surrogate that Postgres refuses to read
  // back out of the json column, so every later turn of the chat would fail.
  it('reads back a clipped card line whose cut falls on an emoji', async () => {
    const kept = MAX_CARD_SUMMARY_LENGTH - '…'.length
    const summary = `Move gym · 2027-01-05 · 18:00 · ${'x'.repeat(kept - 33)}🏋️ then stretch`
    const lines = [denyLine(summary, ''), confirmedLine(summary)]
    await storeRows(conversationId, [
      ['user', 'Move my gym session'],
      ['assistant', ''],
      ['user', lines[0]],
      ['user', lines[1]],
    ])
    const contents = (await readReplayHistory(conversationId, WINDOW)).map((row) => row.content)
    expect(contents.slice(-2)).toEqual(lines)
  })

  it('reads nothing when the conversation holds no turn with text', async () => {
    await storeRows(conversationId, [
      ['user', ''],
      [CUT_OFF_ROLE, ''],
    ])
    expect(await replayed(conversationId)).toEqual([])
  })

  it('leaves cut-off markers out, and never counts them', async () => {
    await storeRows(conversationId, [
      ['user', 'First question'],
      [CUT_OFF_ROLE, ''],
      ['user', 'First question'],
      ['assistant', 'First answer'],
      ['user', TEXT],
      [CUT_OFF_ROLE, ''],
    ])
    expect(await replayed(conversationId)).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: TEXT },
    ])
  })

  // A structured legacy row is still read; replay normalizes it (toModelTurns).
  it('keeps a structured row, and reads this conversation only', async () => {
    const other = await newConversation(OWNER)
    await storeRows(other, [['user', 'Another chat']])
    await storeRows(conversationId, [
      ['assistant', TOOL_BLOCKS],
      ['user', TEXT],
    ])
    expect(await replayed(conversationId)).toEqual([
      { role: 'assistant', content: TOOL_BLOCKS },
      { role: 'user', content: TEXT },
    ])
  })
})

// #878: a user turn is stored under the client's own id for it, unique per
// conversation (messages_conversation_client_message_id_idx), insert-first:
// a resend of a stored message, or two POSTs of one at once, store one row.
describe('storeUserTurn on Postgres (#878)', () => {
  const rowsUnder = async (id: string): Promise<unknown[]> =>
    db
      .select({ clientMessageId: messages.clientMessageId, content: messages.content })
      .from(messages)
      .where(eq(messages.conversationId, id))

  beforeEach(async () => {
    conversationId = await newConversation(OWNER)
  })

  it('stores a turn once: a resend of its client id stores nothing', async () => {
    const clientId = randomUUID()
    expect(await storeUserTurn(conversationId, TEXT, clientId)).toBe(true)
    expect(await storeUserTurn(conversationId, TEXT, clientId)).toBe(false)
    expect(await rowsUnder(conversationId)).toEqual([{ clientMessageId: clientId, content: TEXT }])
  })

  it('two stores of one client id at once: exactly one stores', async () => {
    const clientId = randomUUID()
    const results = await Promise.all([
      storeUserTurn(conversationId, TEXT, clientId),
      storeUserTurn(conversationId, TEXT, clientId),
    ])
    expect(results.sort()).toEqual([false, true])
    expect(await rowsUnder(conversationId)).toHaveLength(1)
  })

  it('the row keeps a server id of its own, and replays under the client id', async () => {
    const clientId = randomUUID()
    await storeUserTurn(conversationId, TEXT, clientId)
    const [row] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
    expect(row!.id).not.toBe(clientId)
    expect((await getConversationMessages(conversationId)).map(({ id }) => id)).toEqual([clientId])
  })

  // The key is per conversation: an id stored in someone else's conversation
  // neither blocks this one nor reads as this turn.
  it("the same client id in another user's conversation is stored, and never read here", async () => {
    const clientId = randomUUID()
    const others = await newConversation(OTHER)
    expect(await storeUserTurn(others, TEXT, clientId)).toBe(true)
    expect(await readResentTurn(OWNER, conversationId, TEXT, clientId)).toBe('unstored')
    expect(await readResentTurn(OWNER, others, TEXT, clientId)).toBe('unstored')
    expect(await storeUserTurn(conversationId, TEXT, clientId)).toBe(true)
    expect(await rowsUnder(conversationId)).toHaveLength(1)
    expect(await rowsUnder(others)).toHaveLength(1)
  })

  it('turns with no client id (an older tab) never collide', async () => {
    expect(await storeUserTurn(conversationId, TEXT)).toBe(true)
    expect(await storeUserTurn(conversationId, TEXT)).toBe(true)
    expect(await rowsUnder(conversationId)).toEqual([
      { clientMessageId: null, content: TEXT },
      { clientMessageId: null, content: TEXT },
    ])
  })

  it('a Retry reads the turn stored under its client id: stored, then answered', async () => {
    const clientId = randomUUID()
    await storeUserTurn(conversationId, TEXT, clientId)
    expect(await readResentTurn(OWNER, conversationId, TEXT, clientId)).toBe('stored')
    await db.insert(messages).values({
      conversationId,
      role: 'assistant',
      content: 'Here is your plan.',
      createdAt: new Date(Date.now() + SECOND_MS),
    })
    expect(await readResentTurn(OWNER, conversationId, TEXT, clientId)).toBe('answered')
  })
})
