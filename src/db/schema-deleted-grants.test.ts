import { describe, expect, it } from 'vitest'
import { getTableConfig, type PgColumn } from 'drizzle-orm/pg-core'
import { deletedAccountGrants, promotions } from '@/db/schema'

// One signup deal per sign-in email, and a deal's limit counts every grant given: what
// stays of a deleted account's grants. The rules on a real Postgres:
// tests/integration/deleted-account-grants-migration.pg.test.ts.

const config = getTableConfig(deletedAccountGrants)

describe('deleted_account_grants', () => {
  it('holds a keyed hash, the deal and a day, and nothing else', () => {
    expect(config.name).toBe('deleted_account_grants')
    expect(
      config.columns.map((column) => [column.name, column.getSQLType(), column.notNull]),
    ).toEqual([
      ['email_hash', 'text', true],
      ['promotion_id', 'uuid', true],
      ['deleted_on', 'date', true],
    ])
  })

  it('points at its deal only, which stays while a row points at it', () => {
    const keys = config.foreignKeys.map((key) => [key.reference().foreignTable, key.onDelete])
    expect(keys).toEqual([[promotions, 'no action']])
  })

  it('holds one row per hash and deal, with an index for the count of a deal', () => {
    const [key] = config.primaryKeys
    expect(key?.columns.map(({ name }) => name)).toEqual(['email_hash', 'promotion_id'])
    const indexes = config.indexes.map(({ config: { name, columns } }) => [
      name,
      columns.map((column) => (column as PgColumn).name),
    ])
    expect(indexes).toEqual([['deleted_account_grants_promotion_id_idx', ['promotion_id']]])
  })

  it('checks that the hash is one', () => {
    expect(config.checks.map(({ name }) => name)).toEqual(['deleted_account_grants_hash_format'])
  })
})
