import { describe, expect, it } from 'vitest'
import { getTableConfig, type PgColumn } from 'drizzle-orm/pg-core'
import { accounts, authSessions, users } from '@/db/schema'

// cybond-specs#63: the sign-in engine's tables.
// tests/integration/auth-engine.pg.test.ts runs every flow on a real Postgres.

describe('auth_sessions', () => {
  const config = getTableConfig(authSessions)

  it('finds a session by its token, one row each, and goes with its person', () => {
    expect(config.name).toBe('auth_sessions')
    expect(authSessions.token.isUnique).toBe(true)
    const [key] = config.foreignKeys
    expect(key!.reference().foreignTable).toBe(users)
    expect(key!.onDelete).toBe('cascade')
    const [index] = config.indexes
    expect(index!.config.columns.map((column) => (column as PgColumn).name)).toEqual(['user_id'])
  })

  it('keeps no address of the visitor, and only a coarse name for their browser', () => {
    expect(config.columns.map(({ name }) => name).sort()).toEqual([
      'by_email_code',
      'created_at',
      'device_label',
      'email_passed_at',
      'expires_at',
      'id',
      'mfa_passed_at',
      'token',
      'updated_at',
      'user_id',
    ])
  })
})

describe('the columns the engine adds to existing tables', () => {
  it('fill in for the rows already there', () => {
    const added = [
      users.emailIsVerified,
      users.updatedAt,
      accounts.id,
      accounts.createdAt,
      accounts.updatedAt,
    ]
    for (const column of added) {
      expect(column.notNull).toBe(true)
      expect(column.hasDefault).toBe(true)
    }
    expect(users.emailIsVerified.default).toBe(false)
  })

  it('hold instants as timestamptz', () => {
    const instants = [
      users.updatedAt,
      accounts.createdAt,
      accounts.updatedAt,
      authSessions.expiresAt,
      authSessions.createdAt,
      authSessions.updatedAt,
    ]
    for (const column of instants) expect(column.getSQLType()).toBe('timestamp with time zone')
  })
})
