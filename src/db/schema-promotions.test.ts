import { getTableConfig } from 'drizzle-orm/pg-core'
import { promotionGrants, promotions, tokenLedger } from '@/db/schema'

// cybond-specs#21: dated token deals. A promotion is either automatic for new
// accounts (`signup`, no code) or redeemed with a code (`code`); each user gets
// each promotion at most once.

describe('promotions', () => {
  const config = getTableConfig(promotions)

  it('carries the deal columns', () => {
    expect(promotions.id.primary).toBe(true)
    expect(promotions.code.notNull).toBe(false)
    expect(promotions.label.notNull).toBe(true)
    expect(promotions.tokens.notNull).toBe(true)
    expect(promotions.kind.notNull).toBe(true)
    expect(promotions.kind.enumValues).toEqual(['signup', 'code'])
    expect(promotions.maxGrants.notNull).toBe(false)
    expect(promotions.createdAt.notNull).toBe(true)
  })

  it('stores its window and creation time as timestamptz instants', () => {
    for (const column of [promotions.startsAt, promotions.endsAt, promotions.createdAt]) {
      expect(column.getSQLType()).toBe('timestamp with time zone')
    }
    expect(promotions.startsAt.notNull).toBe(true)
    expect(promotions.endsAt.notNull).toBe(true)
  })

  it('keeps codes unique case-insensitively', () => {
    const index = config.indexes.find((i) => i.config.name === 'promotions_code_lower_idx')
    expect(index?.config.unique).toBe(true)
  })

  it('checks positive tokens and cap, an ordered window and a code exactly for code deals', () => {
    const names = config.checks.map((c) => c.name).sort()
    expect(names).toEqual([
      'promotions_code_matches_kind',
      'promotions_max_grants_positive',
      'promotions_tokens_positive',
      'promotions_window_ordered',
    ])
  })
})

describe('promotionGrants', () => {
  const config = getTableConfig(promotionGrants)

  it('makes (user, promotion) the key, so a user gets each deal once', () => {
    expect(config.primaryKeys).toHaveLength(1)
    expect(config.primaryKeys[0]!.columns.map((c) => c.name)).toEqual(['user_id', 'promotion_id'])
  })

  it('carries the grant time and the pre-chosen id of its ledger credit', () => {
    expect(promotionGrants.grantedAt.notNull).toBe(true)
    expect(promotionGrants.grantedAt.getSQLType()).toBe('timestamp with time zone')
    expect(promotionGrants.ledgerEntryId.notNull).toBe(true)
    expect(promotionGrants.ledgerEntryId.isUnique).toBe(true)
  })

  it('indexes the promotion for the cap count', () => {
    expect(config.indexes.map((i) => i.config.name)).toContain('promotion_grants_promotion_id_idx')
  })

  it('cascades a deleted user away and keeps grants when a promotion is referenced', () => {
    const actions = config.foreignKeys.map((fk) => fk.onDelete)
    expect(actions).toEqual(['cascade', 'no action'])
  })
})

describe('tokenLedger', () => {
  it('accepts the five kinds of ledger row', () => {
    expect(tokenLedger.type.enumValues).toEqual([
      'monthly_grant',
      'purchase',
      'usage',
      'promotion',
      'refund',
    ])
  })
})
