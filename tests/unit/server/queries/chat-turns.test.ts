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
  // A read that ends at its order (no limit) answers what `ordered` gives.
  const ordered = vi.fn()
  const orderBy = vi.fn(() => ({
    limit,
    then: (ok: (rows: unknown) => unknown, fail: (err: unknown) => unknown) =>
      Promise.resolve(ordered()).then(ok, fail),
  }))
  const where = vi.fn(() => ({ orderBy }))
  const innerJoin = vi.fn(() => ({ where }))
  const leftJoin = vi.fn()
  const from = vi.fn(() => ({ innerJoin, leftJoin, where }))
  const select = vi.fn(() => ({ from }))
  const as = vi.fn()
  const returning = vi.fn()
  const onConflictDoNothing = vi.fn(() => ({ returning }))
  const values = vi.fn(() => ({ onConflictDoNothing }))
  const insert = vi.fn(() => ({ values }))
  return {
    select,
    from,
    innerJoin,
    leftJoin,
    as,
    where,
    orderBy,
    limit,
    ordered,
    insert,
    values,
    onConflictDoNothing,
    returning,
  }
})
vi.mock('@/db', () => ({ db: { select: chain.select, insert: chain.insert } }))

import { messages } from '@/db/schema'
import { CONFIRMED_SIGNAL_PREFIX, DENY_SIGNAL } from '@/lib/chat/card-signal'
import {
  getNewestTurn,
  getNewestTurnAndBalance,
  readReplayHistory,
  readResentTurn,
  readStoredTurnText,
  storeUserTurn,
} from '@/server/queries/chat-turns'

const OWNER = '4a000000-0000-4000-8000-00000000004a'
const CONVO = '4c000000-0000-4000-8000-00000000004c'

function query(arg: unknown): { readonly sql: string; readonly params: unknown[] } {
  return new PgDialect().sqlToQuery(arg as SQL)
}

describe('getNewestTurn (#48)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    chain.limit.mockResolvedValue([{ role: 'user' }])
  })

  it('returns the newest row’s role and time', async () => {
    await expect(getNewestTurn(OWNER, CONVO)).resolves.toEqual({ role: 'user' })
    expect(chain.select).toHaveBeenCalledWith({ role: messages.role })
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

    // #878: a row stored since #878 keeps the client's id in its own column,
    // under a server id; a row stored between #885 and #878 has it as its id.
    const clientRow = (clientMessageId: string): Record<string, unknown> => ({
      ...userRow(OTHER_ID),
      clientMessageId,
    })
    it.each([
      [
        'answered: the reply follows the turn stored under this client id',
        [reply, clientRow(SENT_ID)],
        'answered',
      ],
      [
        'stored: the newest row is the turn stored under this client id',
        [clientRow(SENT_ID)],
        'stored',
      ],
      [
        'unstored: the row’s own id matches but its client id is another',
        [reply, { ...userRow(SENT_ID), clientMessageId: OTHER_ID }],
        'unstored',
      ],
      [
        'answered: a row from before #878 (no client id) stored under this id',
        [reply, { ...userRow(SENT_ID), clientMessageId: null }],
        'answered',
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
  // cut question as the newest row, `stored`, and runs it. The row tying a
  // walk-through to its session (cybond-specs#5) is no turn either.
  it('reads the two newest rows of the caller’s own live conversation, past any marker row', async () => {
    chain.limit.mockResolvedValueOnce([])
    await readResentTurn(OWNER, CONVO, TEXT)
    expect(chain.select).toHaveBeenCalledWith({
      id: messages.id,
      clientMessageId: messages.clientMessageId,
      role: messages.role,
      content: messages.content,
    })
    expect(chain.limit).toHaveBeenCalledWith(2)
    const where = query((chain.where.mock.calls[0] as unknown[])[0])
    expect(where.sql).toBe(
      '(("messages"."conversation_id" = $1 and "conversations"."user_id" = $2 and ' +
        '"conversations"."deleted_at" is null) and "messages"."role" not in ($3, $4))',
    )
    expect(where.params).toEqual([CONVO, OWNER, 'cut_off', 'session'])
    const order = query((chain.orderBy.mock.calls[0] as unknown[])[0])
    expect(order.sql).toBe('"messages"."created_at" desc')
  })

  // An answered card's line can be stored with no reply after it, so it can
  // stand between a turn and its resend.
  describe('past the lines that were only recorded', () => {
    const LINE = `${CONFIRMED_SIGNAL_PREFIX}Swim`
    const past = { pastRecordedLines: true }

    it.each([
      ['stored: this turn, under a recorded line', [user(LINE), user(TEXT)], 'stored'],
      ['answered: this turn and its reply', [user(DENY_SIGNAL), reply, user(TEXT)], 'answered'],
      ['unstored: another turn is newer', [user(LINE), user('Plan my month')], 'unstored'],
    ])('%s', async (_, newestFirst, expected) => {
      chain.limit.mockResolvedValueOnce(newestFirst)
      await expect(readResentTurn(OWNER, CONVO, TEXT, undefined, past)).resolves.toBe(expected)
      expect(chain.limit).toHaveBeenCalledWith(100)
    })

    it('still finds a recorded line that is this very turn', async () => {
      chain.limit.mockResolvedValueOnce([user(LINE), user(TEXT)])
      await expect(readResentTurn(OWNER, CONVO, LINE, undefined, past)).resolves.toBe('stored')
    })

    it('takes a recorded line for the newest turn when not asked to look past it', async () => {
      chain.limit.mockResolvedValueOnce([user(LINE), user(TEXT)])
      await expect(readResentTurn(OWNER, CONVO, TEXT)).resolves.toBe('unstored')
    })
  })
})

describe('readStoredTurnText', () => {
  const TURN = '5e000000-0000-4000-8000-00000000005e'

  beforeEach(() => {
    vi.clearAllMocks()
    // This read ends at its limit, with no order.
    chain.where.mockReturnValueOnce({ limit: chain.limit } as never)
  })

  it('answers the text stored under the id, from the caller’s own live conversation', async () => {
    chain.limit.mockResolvedValueOnce([{ content: 'Plan my week' }])
    await expect(readStoredTurnText(OWNER, CONVO, TURN)).resolves.toBe('Plan my week')
    const where = query((chain.where.mock.calls[0] as unknown[])[0])
    expect(where.sql).toBe(
      '(("messages"."conversation_id" = $1 and "conversations"."user_id" = $2 and ' +
        '"conversations"."deleted_at" is null) and "messages"."role" = $3 and ' +
        '("messages"."client_message_id" = $4 or "messages"."id" = $5))',
    )
    expect(where.params).toEqual([CONVO, OWNER, 'user', TURN, TURN])
    expect(chain.limit).toHaveBeenCalledWith(1)
  })

  it.each([
    ['no row is stored under it', []],
    ['the row holds no plain text', [{ content: [{ type: 'text', text: 'Hi' }] }]],
  ])('is null when %s', async (_, rows) => {
    chain.limit.mockResolvedValueOnce(rows)
    await expect(readStoredTurnText(OWNER, CONVO, TURN)).resolves.toBeNull()
  })
})

// #898, cybond-specs#52: the route's history read. Neither a marker row (a cut
// turn's, a walk-through's) nor an empty reply row counts toward the window; the
// window rule, the json text read and the order on a real Postgres are held in
// tests/integration/chat-turns.pg.test.ts.
describe('readReplayHistory (#898, cybond-specs#52)', () => {
  const WINDOW = { rows: 6, block: 4 }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const REPLAYABLE = '("messages"."conversation_id" = $1 and "messages"."role" not in ($2, $3))'
  const WITH_TEXT =
    '(("messages"."conversation_id" = $10 and "messages"."role" not in ($11, $12)) and ' +
    `"messages"."content" #>> '{}' <> '')`
  const TEXT_ROWS =
    'select "messages"."created_at" as created_at, "messages"."role" as role, ' +
    `"messages"."content" #>> '{}' as line, ` +
    'row_number() over (order by "messages"."created_at") as idx, count(*) over () as total ' +
    `from "messages" where ${WITH_TEXT}`
  const BEFORE_CUT =
    'text_rows.idx <= greatest(ceil((text_rows.total - $4)::numeric / $5), 0) * $6 + 1'
  const QUESTION =
    "text_rows.role = 'user' and not starts_with(text_rows.line, $7) and " +
    'not starts_with(text_rows.line, $8) and not starts_with(text_rows.line, $9)'

  it('reads every row from the window’s first question on, in one statement, past any marker row', async () => {
    chain.ordered.mockResolvedValueOnce([])
    await readReplayHistory(CONVO, WINDOW)
    expect(chain.select).toHaveBeenCalledTimes(1)
    expect(chain.select).toHaveBeenCalledWith()
    expect(chain.from).toHaveBeenCalledWith(messages)
    expect(chain.limit).not.toHaveBeenCalled()
    const where = query((chain.where.mock.calls[0] as unknown[])[0])
    expect(where.sql).toBe(
      `(${REPLAYABLE} and "messages"."created_at" >= (select coalesce(` +
        `max(text_rows.created_at) filter (where ${BEFORE_CUT} and ${QUESTION}), ` +
        `min(text_rows.created_at)) from (${TEXT_ROWS}) as text_rows))`,
    )
    expect(where.params).toEqual([
      CONVO,
      'cut_off',
      'session',
      WINDOW.rows,
      WINDOW.block,
      WINDOW.block,
      '[CONFIRM] ',
      '[CONFIRMED] ',
      '[DENY]',
      CONVO,
      'cut_off',
      'session',
    ])
    const order = query((chain.orderBy.mock.calls[0] as unknown[])[0])
    expect(order.sql).toBe('"messages"."created_at" asc')
  })

  it('answers the rows as read, oldest first', async () => {
    chain.ordered.mockResolvedValueOnce([{ role: 'user' }, { role: 'assistant' }])
    expect(await readReplayHistory(CONVO, WINDOW)).toEqual([
      { role: 'user' },
      { role: 'assistant' },
    ])
  })
})

// #878: the user turn is stored insert-first under the client's id, unique per
// conversation, so a second POST of the same message stores nothing and is
// told so; the race between two is the index's, held on Postgres in
// tests/integration/chat-turns.pg.test.ts.
describe('storeUserTurn (#878)', () => {
  const TEXT = 'Plan my week'
  const CLIENT_ID = '5e000000-0000-4000-8000-00000000005e'

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('stores the user row under the client id and answers true', async () => {
    chain.returning.mockResolvedValueOnce([{ id: 'row-1' }])
    await expect(storeUserTurn(CONVO, TEXT, CLIENT_ID)).resolves.toBe(true)
    expect(chain.insert).toHaveBeenCalledWith(messages)
    expect(chain.values).toHaveBeenCalledWith({
      conversationId: CONVO,
      role: 'user',
      content: TEXT,
      clientMessageId: CLIENT_ID,
    })
    // The server keeps its own row id: the client's never becomes a key
    // shared across conversations.
    expect(chain.values.mock.calls[0]).not.toHaveProperty('0.id')
    expect(chain.onConflictDoNothing).toHaveBeenCalledWith({
      target: [messages.conversationId, messages.clientMessageId],
    })
    expect(chain.returning).toHaveBeenCalledWith({ id: messages.id })
  })

  it('answers false when the conversation already holds a row under that client id', async () => {
    chain.returning.mockResolvedValueOnce([])
    await expect(storeUserTurn(CONVO, TEXT, CLIENT_ID)).resolves.toBe(false)
  })

  it('stores a turn with no client id (an older tab) with a null one', async () => {
    chain.returning.mockResolvedValueOnce([{ id: 'row-1' }])
    await expect(storeUserTurn(CONVO, TEXT)).resolves.toBe(true)
    expect(chain.values).toHaveBeenCalledWith({
      conversationId: CONVO,
      role: 'user',
      content: TEXT,
      clientMessageId: null,
    })
  })

  it('throws what the insert throws', async () => {
    chain.returning.mockRejectedValueOnce(new Error('db down'))
    await expect(storeUserTurn(CONVO, TEXT, CLIENT_ID)).rejects.toThrow('db down')
  })
})

// #871: the chat page reads the newest turn and the balance together, in ONE
// statement, so one snapshot: two reads could straddle a reply's commit and
// show the reply beside the balance from before its charge. The read against
// a real Postgres, and the race: tests/integration/reply-charge.pg.test.ts.
describe('getNewestTurnAndBalance (#871)', () => {
  const NEWEST = { role: 'newest.role' }

  beforeEach(() => {
    vi.clearAllMocks()
    chain.limit.mockReturnValue({ as: chain.as })
    chain.as.mockReturnValue(NEWEST)
    chain.leftJoin.mockResolvedValue([{ tokenBalance: '98', newestTurn: { role: 'assistant' } }])
  })

  it('answers the newest turn and the balance', async () => {
    await expect(getNewestTurnAndBalance(OWNER, CONVO)).resolves.toEqual({
      newestTurn: { role: 'assistant' },
      tokenBalance: 98,
    })
  })

  it('reads both in one statement: the balance beside the newest turn of the caller’s own chat', async () => {
    await getNewestTurnAndBalance(OWNER, CONVO)
    expect(chain.select).toHaveBeenCalledTimes(2)
    // The newest turn, scoped as getNewestTurn's, as a subquery.
    expect(chain.select).toHaveBeenNthCalledWith(1, { role: messages.role })
    const where = query((chain.where.mock.calls[0] as unknown[])[0])
    expect(where.sql).toBe(
      '("messages"."conversation_id" = $1 and "conversations"."user_id" = $2 and ' +
        '"conversations"."deleted_at" is null)',
    )
    expect(where.params).toEqual([CONVO, OWNER])
    expect(chain.limit).toHaveBeenCalledWith(1)
    expect(chain.as).toHaveBeenCalledWith('newest')
    // The one statement: the balance as a scalar subquery, and that turn left-joined.
    const fields = (chain.select.mock.calls[1] as unknown[])[0] as {
      readonly tokenBalance: unknown
      readonly newestTurn: unknown
    }
    expect(fields.newestTurn).toEqual(NEWEST)
    const balance = query(fields.tokenBalance)
    expect(balance.sql).toBe(
      '(select coalesce(sum("token_ledger"."amount"), 0) from "token_ledger" ' +
        'where "token_ledger"."user_id" = $1)',
    )
    expect(balance.params).toEqual([OWNER])
    expect(query((chain.from.mock.calls[1] as unknown[])[0]).sql).toBe('(select 1) as "one"')
    const [joined, on] = chain.leftJoin.mock.calls[0] as unknown[]
    expect(joined).toBe(NEWEST)
    expect(query(on).sql).toBe('true')
  })

  it('a conversation with no rows (or not the caller’s) has no newest turn; 0 credits is 0', async () => {
    chain.leftJoin.mockResolvedValueOnce([{ tokenBalance: '0', newestTurn: null }])
    await expect(getNewestTurnAndBalance(OWNER, CONVO)).resolves.toEqual({
      newestTurn: undefined,
      tokenBalance: 0,
    })
  })

  it('answers no turn and 0 credits when the read answers no row', async () => {
    chain.leftJoin.mockResolvedValueOnce([])
    await expect(getNewestTurnAndBalance(OWNER, CONVO)).resolves.toEqual({
      newestTurn: undefined,
      tokenBalance: 0,
    })
  })
})
