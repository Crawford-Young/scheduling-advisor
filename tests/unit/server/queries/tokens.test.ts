import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSelect = vi.hoisted(() => {
  const mockWhere = vi.fn().mockResolvedValue([{ balance: 500 }])
  const mockFrom = vi.fn().mockReturnValue({ where: mockWhere })
  const select = vi.fn().mockReturnValue({ from: mockFrom })
  return { select, mockFrom, mockWhere }
})

// Each insert records its table, row and conflict target; the batch gets the
// recorded statements, in order.
const mockWrite = vi.hoisted(() => {
  interface Statement {
    readonly table: unknown
    readonly row: unknown
    readonly conflict: unknown
  }
  const insert = vi.fn((table: unknown) => ({
    values: (row: unknown) => ({
      onConflictDoNothing: (conflict: unknown): Statement => ({ table, row, conflict }),
    }),
  }))
  const batch = vi.fn().mockResolvedValue([])
  return { insert, batch }
})

vi.mock('@/db', () => ({
  db: { select: mockSelect.select, insert: mockWrite.insert, batch: mockWrite.batch },
}))
vi.mock('@/db/schema', () => ({
  tokenLedger: { name: 'token_ledger', id: 'token_ledger.id' },
  messages: { name: 'messages', id: 'messages.id' },
}))
vi.mock('drizzle-orm', () => ({
  eq: vi.fn(),
  sql: vi.fn().mockReturnValue('sql_expr'),
}))

import { getTokenBalance, storeChargedReply } from '@/server/queries/tokens'
import { messages, tokenLedger } from '@/db/schema'

describe('getTokenBalance', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns balance from ledger sum', async () => {
    const balance = await getTokenBalance('user-1')
    expect(balance).toBe(500)
    expect(mockSelect.select).toHaveBeenCalled()
  })

  it('returns 0 when no rows exist', async () => {
    mockSelect.mockWhere.mockResolvedValueOnce([{ balance: 0 }])
    const balance = await getTokenBalance('user-2')
    expect(balance).toBe(0)
  })

  it('returns 0 when query returns empty array', async () => {
    mockSelect.mockWhere.mockResolvedValueOnce([])
    const balance = await getTokenBalance('user-3')
    expect(balance).toBe(0)
  })
})

// #871: a reply row and its charge are one write. Stored apart, a reloaded
// page read the reply before its charge (a stale balance), and a charge that
// failed, or a function stopped between the two, left a stored reply that no
// Retry would ever charge. Postgres behaviour: tests/integration/reply-charge.pg.test.ts.
describe('storeChargedReply', () => {
  beforeEach(() => vi.clearAllMocks())

  const REPLY = {
    conversationId: 'conv-1',
    content: 'Here is your week.',
    replyId: 'reply-1',
    chargeId: 'charge-1',
  }

  function batched(): ReadonlyArray<{ table: unknown; row: unknown; conflict: unknown }> {
    expect(mockWrite.batch).toHaveBeenCalledTimes(1)
    return mockWrite.batch.mock.calls[0]![0] as never
  }

  it('sends the reply row and its usage row as one batch, under the ids it is given', async () => {
    await storeChargedReply('user-1', 1500, REPLY)
    expect(batched()).toEqual([
      {
        table: messages,
        row: { id: 'reply-1', conversationId: 'conv-1', role: 'assistant', content: REPLY.content },
        conflict: { target: messages.id },
      },
      {
        table: tokenLedger,
        row: { id: 'charge-1', userId: 'user-1', type: 'usage', amount: -2 },
        conflict: { target: tokenLedger.id },
      },
    ])
  })

  it('rounds up to the nearest credit (1001 tokens = 2 credits)', async () => {
    await storeChargedReply('user-1', 1001, REPLY)
    expect(batched()[1]!.row).toEqual(expect.objectContaining({ amount: -2 }))
  })

  it('charges exactly 1 credit for 1000 tokens', async () => {
    await storeChargedReply('user-1', 1000, REPLY)
    expect(batched()[1]!.row).toEqual(expect.objectContaining({ amount: -1 }))
  })

  it('stores an empty reply the same way', async () => {
    await storeChargedReply('user-1', 1000, { ...REPLY, content: '' })
    expect(batched()[0]!.row).toEqual(expect.objectContaining({ content: '' }))
  })

  it('rejects when the batch fails', async () => {
    mockWrite.batch.mockRejectedValueOnce(new Error('db down'))
    await expect(storeChargedReply('user-1', 1000, REPLY)).rejects.toThrow('db down')
  })
})
