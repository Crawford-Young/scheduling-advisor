import { describe, expect, it } from 'vitest'
import { getTableConfig, type PgColumn } from 'drizzle-orm/pg-core'
import { connections, users } from '@/db/schema'

// cybond-specs#63: a person's outside accounts, one row per person per provider.
// tests/integration/connections.pg.test.ts proves the rules on a real Postgres.

const config = getTableConfig(connections)

describe('connections', () => {
  it('keys one row per person per provider, and goes with its person', () => {
    expect(config.name).toBe('connections')
    const [index, ...rest] = config.indexes
    expect(rest).toEqual([])
    expect(index!.config.unique).toBe(true)
    expect(index!.config.columns.map((column) => (column as PgColumn).name)).toEqual([
      'user_id',
      'provider',
    ])
    const [key] = config.foreignKeys
    expect(key!.reference().foreignTable).toBe(users)
    expect(key!.onDelete).toBe('cascade')
  })

  it('holds instants as timestamptz, and checks provider, status and tokens', () => {
    for (const column of [connections.expiresAt, connections.createdAt, connections.updatedAt]) {
      expect(column.getSQLType()).toBe('timestamp with time zone')
    }
    expect(config.checks.map(({ name }) => name).sort()).toEqual([
      'connections_provider_valid',
      'connections_status_matches_tokens',
      'connections_status_valid',
      'connections_tokens_encrypted',
    ])
  })
})
