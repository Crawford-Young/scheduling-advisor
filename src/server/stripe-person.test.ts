// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/pg-proxy'

interface Statement {
  readonly sql: string
  readonly params: readonly unknown[]
}

// The real query builder, over a stand-in for the driver that answers a select
// with `row` and records what was sent.
const sent: Statement[] = []
let row: (string | null)[] | null = null
const db = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('@/db', () => ({
  get db() {
    return db.current
  },
}))
vi.mock('@/lib/stripe', () => ({ stripe: {} }))

import { linkStripeCustomer, loadStripePerson, stripeIdOf } from '@/server/stripe-person'

const PERSON = { id: 'user-1', email: 'a@example.com', stripeCustomerId: null }

beforeEach(() => {
  sent.length = 0
  row = ['user-1', 'a@example.com', 'cus_row']
  db.current = drizzle(async (sql, params) => {
    sent.push({ sql, params })
    return { rows: sql.startsWith('select') && row !== null ? [row] : [] }
  })
})

describe('loadStripePerson', () => {
  it("reads the id, email and customer of that user's own row", async () => {
    expect(await loadStripePerson('user-1')).toEqual({
      id: 'user-1',
      email: 'a@example.com',
      stripeCustomerId: 'cus_row',
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.sql).toContain('where "users"."id" = $1')
    expect(sent[0]!.params).toContain('user-1')
  })

  it('answers null when there is no such user', async () => {
    row = null
    expect(await loadStripePerson('user-1')).toBeNull()
  })
})

describe('linkStripeCustomer', () => {
  it('stores the customer only while the row has none, and answers what the row holds', async () => {
    expect(await linkStripeCustomer(PERSON, 'cus_new')).toBe('cus_row')
    expect(sent[0]!.sql).toBe(
      'update "users" set "stripe_customer_id" = $1 where ("users"."id" = $2 and "users"."stripe_customer_id" is null)',
    )
    expect(sent[0]!.params).toEqual(['cus_new', 'user-1'])
    expect(sent[1]!.sql).toMatch(/^select/)
  })

  it('replaces a customer only while the row still holds that one', async () => {
    await linkStripeCustomer({ ...PERSON, stripeCustomerId: 'cus_gone' }, 'cus_new')
    expect(sent[0]!.sql).toContain('"users"."stripe_customer_id" = $3')
    expect(sent[0]!.params).toEqual(['cus_new', 'user-1', 'cus_gone'])
  })

  it.each([
    ['the user is gone', null],
    ['the row holds no customer', ['user-1', 'a@example.com', null]],
  ])('throws when %s', async (_label, after) => {
    row = after
    await expect(linkStripeCustomer(PERSON, 'cus_new')).rejects.toThrow('holds no Stripe customer')
  })
})

describe('stripeIdOf', () => {
  it('reads the id of a reference, expanded or not', () => {
    expect(stripeIdOf('cus_1')).toBe('cus_1')
    expect(stripeIdOf({ id: 'cus_1' })).toBe('cus_1')
  })
})
