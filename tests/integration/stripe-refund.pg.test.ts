import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// What a returned payment leaves of a balance, on a real Postgres: signed events
// through the webhook's own route, over the neon-http driver
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). Only Stripe's
// own answers are played: payment `pi_x` paid the pack sold in checkout `x`.

vi.mock('server-only', () => ({}))
vi.mock('@/lib/stripe', async () => {
  const { default: Stripe } = await import('stripe')
  return {
    stripe: {
      webhooks: new Stripe('sk_test_integration').webhooks,
      invoicePayments: { list: async () => ({ data: [] }) },
      checkout: {
        sessions: {
          list: async ({ payment_intent }: { payment_intent: string }) => ({
            data: [{ id: payment_intent.replace('pi_', '') }],
          }),
        },
      },
    },
  }
})

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/stripe/webhook/route'
import { db } from '@/db'
import { conversations, tokenLedger, users } from '@/db/schema'
import { env } from '@/env'
import { stripe } from '@/lib/stripe'
import { stripeObjectLedgerId } from '@/lib/stripe-ledger-id'
import { getTokenBalance, storeChargedReply } from '@/server/queries/tokens'
import { resetDatabase } from '../e2e/support/database'
import { holdAfter, restoreFetch } from './support/race'

const PERSON = 'stripe-refund-person'
const OTHER = 'stripe-refund-other'
const OK = 200
const PACK = 300
const TOKENS_PER_CREDIT = 1_000

async function deliver(type: string, object: object): Promise<void> {
  const payload = JSON.stringify({ id: `evt_${randomUUID()}`, type, data: { object } })
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: env.STRIPE_WEBHOOK_SECRET,
  })
  const response = await POST(
    new NextRequest('http://localhost/api/stripe/webhook', {
      method: 'POST',
      body: payload,
      headers: { 'stripe-signature': signature },
    }),
  )
  expect(response.status).toBe(OK)
}

const refund = (checkout: string): Promise<void> =>
  deliver('charge.refunded', { payment_intent: `pi_${checkout}`, refunded: true })
const loseDispute = (checkout: string): Promise<void> =>
  deliver('charge.dispute.closed', { payment_intent: `pi_${checkout}`, status: 'lost' })

async function buy(checkout: string, userId = PERSON): Promise<void> {
  const id = stripeObjectLedgerId('checkout.session.completed', checkout)
  await db.insert(tokenLedger).values({ id, userId, type: 'purchase', amount: PACK })
}

async function use(credits: number): Promise<void> {
  const conversationId = randomUUID()
  await db.insert(conversations).values({ id: conversationId, userId: PERSON })
  await storeChargedReply(PERSON, credits * TOKENS_PER_CREDIT, {
    conversationId,
    content: 'Done.',
    replyId: randomUUID(),
    chargeId: randomUUID(),
  })
}

async function taken(): Promise<number[]> {
  const rows = await db.select().from(tokenLedger).where(eq(tokenLedger.type, 'refund'))
  return rows.map((row) => row.amount)
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  for (const id of [PERSON, OTHER]) {
    await db.delete(users).where(eq(users.id, id))
    await db.insert(users).values({ id, email: `${id}@example.com` })
  }
  await buy('cs_other', OTHER)
})

afterEach(async () => {
  restoreFetch()
  expect(await getTokenBalance(OTHER)).toBe(PACK)
})

describe('what a returned payment takes back on Postgres', () => {
  it.each([
    ['nothing used: all of it', 0, -PACK, 0],
    ['some used: what is left', 120, -180, 0],
    ['all used: nothing', PACK, 0, 0],
    ['a balance below zero already: nothing, and it stays', 310, 0, -10],
  ])('%s', async (_label, used, amount, balance) => {
    await buy('cs_1')
    if (used > 0) await use(used)
    await refund('cs_1')
    expect(await taken()).toEqual([amount])
    expect(await getTokenBalance(PERSON)).toBe(balance)
  })

  it('tokens from another payment stay when the returned one covers its own', async () => {
    await buy('cs_1')
    await buy('cs_2')
    await use(50)
    await refund('cs_1')
    expect(await getTokenBalance(PERSON)).toBe(250)
  })

  it('a payment that credited nothing here changes nothing', async () => {
    await buy('cs_1')
    await refund('cs_unknown')
    expect(await taken()).toEqual([])
  })

  it('takes once: a resend, a second event and tokens bought since change nothing', async () => {
    await buy('cs_1')
    await use(PACK)
    await refund('cs_1')
    await buy('cs_2')
    await refund('cs_1')
    await loseDispute('cs_1')
    expect(await taken()).toEqual([0])
    expect(await getTokenBalance(PERSON)).toBe(PACK)
  })
})

describe('a returned payment at the same time as another write, on Postgres', () => {
  it('two payments returned at once never take the balance below zero', async () => {
    await buy('cs_1')
    await buy('cs_2')
    await use(400)
    const held = holdAfter('select "id" from "users"', (sql) => sql.startsWith('insert'))
    await Promise.all([
      refund('cs_1'),
      vi.waitUntil(() => held.sent()).then(() => loseDispute('cs_2')),
    ])
    expect(await getTokenBalance(PERSON)).toBe(0)
    expect((await taken()).sort((a, b) => a - b)).toEqual([-200, 0])
  })

  it('a chat being charged first: what it used is not taken again', async () => {
    await buy('cs_1')
    const held = holdAfter('insert into "messages"', (sql) =>
      sql.startsWith('insert into "token_ledger"'),
    )
    await Promise.all([use(100), vi.waitUntil(() => held.sent()).then(() => refund('cs_1'))])
    expect(await taken()).toEqual([-200])
    expect(await getTokenBalance(PERSON)).toBe(0)
  })
})
