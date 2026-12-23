import { describe, expect, it } from 'vitest'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import {
  authenticatorApps,
  authSessions,
  passkeyChallenges,
  passkeys,
  recoveryCodes,
  users,
} from '@/db/schema'

// The second step's tables (docs/agents/mfa.md).
// tests/integration/mfa.pg.test.ts runs every flow on a real Postgres.

const TABLES: readonly PgTable[] = [passkeys, authenticatorApps, recoveryCodes, passkeyChallenges]

describe('the second-step tables', () => {
  it('go with their person', () => {
    for (const table of TABLES) {
      const [key] = getTableConfig(table).foreignKeys
      expect(key!.reference().foreignTable).toBe(users)
      expect(key!.onDelete).toBe('cascade')
    }
  })

  it('hold every instant as timestamptz', () => {
    const instants = [authSessions, ...TABLES]
      .flatMap((table) => getTableConfig(table).columns)
      .filter(({ name }) => name.endsWith('_at'))
    expect(instants.length).toBeGreaterThan(0)
    for (const column of instants) expect(column.getSQLType()).toBe('timestamp with time zone')
  })

  it('keep one row per passkey, per authenticator and per recovery code', () => {
    expect(passkeys.credentialId.isUnique).toBe(true)
    expect(authenticatorApps.userId.primary).toBe(true)
    expect(recoveryCodes.codeHash.primary).toBe(true)
  })
})

describe('the columns a session gains', () => {
  it('are empty for every session already open, so nobody is signed out', () => {
    expect(authSessions.mfaPassedAt.notNull).toBe(false)
    expect(authSessions.deviceLabel.notNull).toBe(false)
  })
})
