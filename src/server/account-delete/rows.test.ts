// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ execute: vi.fn() }))
vi.mock('@/db', () => ({ db: { execute: h.execute } }))

import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

import { deleteAccountRows } from './rows'

// What the statement removes is proved on Postgres, in
// tests/integration/account-delete.pg.test.ts. This holds its shape and answers.
describe('deleteAccountRows', () => {
  beforeEach(() => {
    h.execute.mockReset()
  })

  it('deletes in one statement, given only the id as a parameter', async () => {
    h.execute.mockResolvedValue({ rows: [{ id: 'user-1' }] })
    expect(await deleteAccountRows('user-1')).toBe(true)
    expect(h.execute).toHaveBeenCalledTimes(1)
    const query = new PgDialect().sqlToQuery(h.execute.mock.calls[0]![0] as SQL)
    expect(query.params).toEqual(['user-1'])
    expect(query.sql).toContain('DELETE FROM users WHERE id = $1')
  })

  it('answers false when there was no such account', async () => {
    h.execute.mockResolvedValue({ rows: [] })
    expect(await deleteAccountRows('user-1')).toBe(false)
  })

  it('rejects when the statement fails', async () => {
    h.execute.mockRejectedValue(new Error('down'))
    await expect(deleteAccountRows('user-1')).rejects.toThrow('down')
  })
})
