// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const send = vi.hoisted(() => vi.fn())
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: drizzle(send) }
})

import { sweepKeptGrants } from './kept-grants'

// Which rows go is proved on Postgres, in tests/integration/deal-limit.pg.test.ts.
describe('sweepKeptGrants', () => {
  beforeEach(() => {
    send.mockReset()
  })

  it('is one delete, and answers how many rows went', async () => {
    send.mockResolvedValue({ rows: [['deal-1'], ['deal-2']] })
    await expect(sweepKeptGrants()).resolves.toBe(2)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toMatch(/^delete from "deleted_account_grants"/)
  })

  it('rejects when the statement fails', async () => {
    send.mockRejectedValue(new Error('down'))
    await expect(sweepKeptGrants()).rejects.toThrow()
  })
})
