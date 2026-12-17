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
import { getNewestTurn } from '@/server/queries/chat-turns'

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
