// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  batch: vi.fn(),
  execute: vi.fn((query: unknown) => query),
}))
vi.mock('@/db', () => ({ db: { batch: h.batch, execute: h.execute } }))

import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

import { deleteAccountRows } from './rows'

const HASH = 'a'.repeat(64)

// What the statements remove and keep is proved on Postgres, in
// tests/integration/account-delete.pg.test.ts and deal-limit.pg.test.ts. This
// holds their shape and answers.
describe('deleteAccountRows', () => {
  beforeEach(() => {
    h.batch.mockReset()
  })

  it('locks the person, then deletes, in one batch given only the id and the hash', async () => {
    h.batch.mockResolvedValue([{ rows: [{ id: 'user-1' }] }, { rows: [{ id: 'user-1' }] }])
    expect(await deleteAccountRows('user-1', HASH)).toBe(true)
    expect(h.batch).toHaveBeenCalledTimes(1)
    const [lock, remove] = (h.batch.mock.calls[0]![0] as SQL[]).map((query) =>
      new PgDialect().sqlToQuery(query),
    )
    expect(lock).toMatchObject({
      sql: 'SELECT id FROM users WHERE id = $1 FOR UPDATE',
      params: ['user-1'],
    })
    expect(new Set(remove!.params)).toEqual(new Set(['user-1', HASH]))
    expect(remove!.sql).toContain('DELETE FROM users WHERE id = $')
  })

  it('takes null for an email that could not be hashed', async () => {
    h.batch.mockResolvedValue([{ rows: [] }, { rows: [{ id: 'user-1' }] }])
    expect(await deleteAccountRows('user-1', null)).toBe(true)
  })

  it('answers false when there was no such account', async () => {
    h.batch.mockResolvedValue([{ rows: [] }, { rows: [] }])
    expect(await deleteAccountRows('user-1', HASH)).toBe(false)
  })

  it('rejects when a statement fails', async () => {
    h.batch.mockRejectedValue(new Error('down'))
    await expect(deleteAccountRows('user-1', HASH)).rejects.toThrow('down')
  })
})
