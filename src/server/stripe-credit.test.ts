// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'

// The credit as the SQL that would reach Postgres; what it does there is held by
// tests/integration/stripe-credit.pg.test.ts.
const calls = vi.hoisted(() => [] as { sql: string; params: unknown[] }[])
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params })
      return { rows: [] }
    }),
  }
})

import { stripeEventLedgerId, stripeObjectLedgerId } from '@/lib/stripe-ledger-id'
import { creditTokens } from '@/server/stripe-credit'

const event = {
  id: 'evt_1',
  type: 'invoice.paid',
  data: { object: { id: 'in_1' } },
} as unknown as Stripe.InvoicePaidEvent

beforeEach(() => {
  calls.length = 0
})

describe('creditTokens', () => {
  it('writes one statement, under the id of the event type and its object', async () => {
    await creditTokens(event, 'user-1', 600, 'monthly_grant')
    expect(calls).toHaveLength(1)
    const [{ sql, params }] = calls as [(typeof calls)[number]]
    expect(sql).toMatch(
      /^insert into "token_ledger" .*select .* where not exists \(select .*\) on conflict \("id"\) do nothing$/,
    )
    expect(params).toEqual([
      stripeObjectLedgerId('invoice.paid', 'in_1'),
      'user-1',
      'monthly_grant',
      600,
      stripeEventLedgerId('evt_1'),
    ])
  })
})
