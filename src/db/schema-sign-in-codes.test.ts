import { getTableConfig, type PgColumn } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { authSessions, signInCodes } from '@/db/schema'

// tests/integration/sign-in-code.pg.test.ts runs the flow on a real Postgres.

describe('sign_in_codes', () => {
  const config = getTableConfig(signInCodes)

  it('holds a keyed hash and never whose code it is', () => {
    expect(config.name).toBe('sign_in_codes')
    expect(config.columns.map(({ name }) => name).sort()).toEqual([
      'code_hash',
      'expires_at',
      'id',
      'tries_left',
    ])
    expect(config.foreignKeys).toEqual([])
    expect(config.columns.every(({ notNull }) => notNull)).toBe(true)
  })

  it('finds what has expired by its index', () => {
    const [index] = config.indexes
    expect(index!.config.columns.map((column) => (column as PgColumn).name)).toEqual(['expires_at'])
  })
})

it('a session says whether an emailed code opened it, and older ones say no', () => {
  expect(authSessions.byEmailCode.notNull).toBe(true)
  expect(authSessions.byEmailCode.default).toBe(false)
})
