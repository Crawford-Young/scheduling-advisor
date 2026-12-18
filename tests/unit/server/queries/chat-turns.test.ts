import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// #48: the newest stored row of the caller's own live conversation, which the
// chat page reads to tell a reply still being generated. A plain server
// module: owner-bound by its userId argument, never by auth(). The SQL's
// scoping against a real Postgres is the Retry check's, in
// tests/integration/chat-turns.pg.test.ts; this holds the shape of the read.

const chain = vi.hoisted(() => {
  const limit = vi.fn()
  const orderBy = vi.fn(() => ({ limit }))
  const where = vi.fn(() => ({ orderBy }))
  const innerJoin = vi.fn(() => ({ where }))
  const from = vi.fn(() => ({ innerJoin }))
  const select = vi.fn(() => ({ from }))
  return { select, from, innerJoin, where, orderBy, limit }
})
vi.mock('@/db', () => ({ db: { select: chain.select } }))

import { messages } from '@/db/schema'
import { getNewestTurn, readResentTurn } from '@/server/queries/chat-turns'

const OWNER = '4a000000-0000-4000-8000-00000000004a'
const CONVO = '4c000000-0000-4000-8000-00000000004c'
const SENT = new Date('2026-12-07T20:00:00Z')

function query(arg: unknown): { readonly sql: string; readonly params: unknown[] } {
  return new PgDialect().sqlToQuery(arg as SQL)
}

describe('getNewestTurn (#48)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    chain.limit.mockResolvedValue([{ role: 'user', createdAt: SENT }])
  })

  it('returns the newest row’s role and time', async () => {
    await expect(getNewestTurn(OWNER, CONVO)).resolves.toEqual({ role: 'user', createdAt: SENT })
    expect(chain.select).toHaveBeenCalledWith({
      role: messages.role,
      createdAt: messages.createdAt,
    })
    expect(chain.limit).toHaveBeenCalledWith(1)
  })

  it('is undefined for a conversation with no rows (or not the caller’s)', async () => {
    chain.limit.mockResolvedValueOnce([])
    await expect(getNewestTurn(OWNER, CONVO)).resolves.toBeUndefined()
  })

  it('reads only the caller’s own live conversation, newest first', async () => {
    await getNewestTurn(OWNER, CONVO)
    const where = query((chain.where.mock.calls[0] as unknown[])[0])
    expect(where.sql).toBe(
      '("messages"."conversation_id" = $1 and "conversations"."user_id" = $2 and ' +
        '"conversations"."deleted_at" is null)',
    )
    expect(where.params).toEqual([CONVO, OWNER])
    const order = query((chain.orderBy.mock.calls[0] as unknown[])[0])
    expect(order.sql).toBe('"messages"."created_at" desc')
    const join = query((chain.innerJoin.mock.calls[0] as unknown[])[1])
    expect(join.sql).toBe('"conversations"."id" = "messages"."conversation_id"')
  })
})

// cybond-specs#48 review: what a resent (regenerate) user turn finds stored.
// The rows' order and scoping against Postgres: tests/integration/chat-turns.pg.test.ts.
describe('readResentTurn (#48)', () => {
  const TEXT = 'Plan my week'
  const user = (content: unknown): { role: string; content: unknown } => ({ role: 'user', content })
  const reply = { role: 'assistant', content: 'Here is your plan.' }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['stored: the newest row is this user turn', [user(TEXT), reply], 'stored'],
    ['answered: the newest row is the reply to this user turn', [reply, user(TEXT)], 'answered'],
    ['unstored: the reply answers another question', [reply, user('Plan my month')], 'unstored'],
    ['unstored: the newest row is another user turn', [user('Plan my month')], 'unstored'],
    ['unstored: a reply with no user row before it', [reply], 'unstored'],
    ['unstored: two replies in a row', [reply, reply], 'unstored'],
    [
      'unstored: a structured row with the same text',
      [user([{ type: 'text', text: TEXT }])],
      'unstored',
    ],
    ['unstored: an empty conversation', [], 'unstored'],
  ])('%s', async (_, newestFirst, expected) => {
    chain.limit.mockResolvedValueOnce(newestFirst)
    await expect(readResentTurn(OWNER, CONVO, TEXT)).resolves.toBe(expected)
  })

  // #885: the resent turn's own id tells its answered turn apart from an
  // identical question whose send was never stored.
  describe('with the resent turn’s id', () => {
    const SENT_ID = '5e000000-0000-4000-8000-00000000005e'
    const OTHER_ID = '5f000000-0000-4000-8000-00000000005f'
    const userRow = (id: string): { id: string; role: string; content: unknown } => ({
      id,
      ...user(TEXT),
    })

    it.each([
      ['answered: the reply follows this very turn', [reply, userRow(SENT_ID)], 'answered'],
      [
        'unstored: the reply follows an identical, earlier turn',
        [reply, userRow(OTHER_ID)],
        'unstored',
      ],
      ['stored: the newest row is this turn', [userRow(SENT_ID), reply], 'stored'],
      // Run unstored, so its reply follows this very row: a second Retry of it
      // then reads as answered, never as another identical question.
      [
        'unstored: the newest row is an identical turn stored under another id',
        [userRow(OTHER_ID), reply],
        'unstored',
      ],
    ])('%s', async (_, newestFirst, expected) => {
      chain.limit.mockResolvedValueOnce(newestFirst)
      await expect(readResentTurn(OWNER, CONVO, TEXT, SENT_ID)).resolves.toBe(expected)
    })

    it('without an id (an older tab), an identical answered turn still reads as answered', async () => {
      chain.limit.mockResolvedValueOnce([reply, userRow(OTHER_ID)])
      await expect(readResentTurn(OWNER, CONVO, TEXT)).resolves.toBe('answered')
    })
  })

  // #894: a cut-off marker is no turn, so the Retry of a cut turn finds the
  // cut question as the newest row, `stored`, and runs it.
  it('reads the two newest rows of the caller’s own live conversation, past any cut-off marker', async () => {
    chain.limit.mockResolvedValueOnce([])
    await readResentTurn(OWNER, CONVO, TEXT)
    expect(chain.select).toHaveBeenCalledWith({
      id: messages.id,
      role: messages.role,
      content: messages.content,
    })
    expect(chain.limit).toHaveBeenCalledWith(2)
    const where = query((chain.where.mock.calls[0] as unknown[])[0])
    expect(where.sql).toBe(
      '(("messages"."conversation_id" = $1 and "conversations"."user_id" = $2 and ' +
        '"conversations"."deleted_at" is null) and "messages"."role" <> $3)',
    )
    expect(where.params).toEqual([CONVO, OWNER, 'cut_off'])
    const order = query((chain.orderBy.mock.calls[0] as unknown[])[0])
    expect(order.sql).toBe('"messages"."created_at" desc')
  })
})
