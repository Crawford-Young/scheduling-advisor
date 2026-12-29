import { describe, expect, it } from 'vitest'
import { getTableConfig, type PgColumn } from 'drizzle-orm/pg-core'
import { siteBlockRules, users } from '@/db/schema'

// Issue #841: the sites a person blocks, and the titles that unblock each.
// tests/integration/site-block-rules-migration.pg.test.ts proves the rules on a real Postgres.

const config = getTableConfig(siteBlockRules)

describe('site_block_rules', () => {
  it('goes with its person, and points at no event or series', () => {
    expect(config.name).toBe('site_block_rules')
    const keys = config.foreignKeys.map((key) => [key.reference().foreignTable, key.onDelete])
    expect(keys).toEqual([[users, 'cascade']])
  })

  it('holds one rule per person and domain', () => {
    const indexes = config.indexes.map(({ config: { name, unique, columns } }) => ({
      name,
      unique,
      columns: columns.map((column) => (column as PgColumn).name),
    }))
    expect(indexes).toEqual([
      { name: 'site_block_rules_user_domain_unq', unique: true, columns: ['user_id', 'domain'] },
    ])
  })

  it('holds its titles as a list that is never null, and starts empty', () => {
    expect(siteBlockRules.unblockTitles.getSQLType()).toBe('jsonb')
    expect(siteBlockRules.unblockTitles.notNull).toBe(true)
    expect(siteBlockRules.unblockTitles.default).toEqual([])
  })

  it('holds instants as timestamptz, and checks its domain and its list', () => {
    for (const column of [siteBlockRules.createdAt, siteBlockRules.updatedAt]) {
      expect(column.getSQLType()).toBe('timestamp with time zone')
      expect(column.notNull).toBe(true)
    }
    expect(config.checks.map(({ name }) => name).sort()).toEqual([
      'site_block_rules_domain_length',
      'site_block_rules_domain_lowercase',
      'site_block_rules_unblock_titles_array',
    ])
  })
})
