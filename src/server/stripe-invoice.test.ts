// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'

const listLineItems = vi.hoisted(() => vi.fn())
vi.mock('@/lib/stripe', () => ({ stripe: { invoices: { listLineItems } } }))

import { renewalPriceIds } from '@/server/stripe-invoice'

type Line = Readonly<Record<string, unknown>>

const pricing = (price: unknown): Line => ({
  pricing: { type: 'price_details', price_details: { price, product: 'prod_1' } },
})

// Lines as the pinned API version shapes them.
const renewal = (price: unknown): Line => ({
  ...pricing(price),
  parent: {
    type: 'subscription_item_details',
    subscription_item_details: { proration: false, subscription_item: 'si_1' },
    invoice_item_details: null,
  },
})
const proratedItem = (price: unknown): Line => ({
  ...pricing(price),
  parent: {
    type: 'subscription_item_details',
    subscription_item_details: { proration: true, subscription_item: 'si_1' },
    invoice_item_details: null,
  },
})
const invoiceItem = (price: unknown, proration: boolean): Line => ({
  ...pricing(price),
  parent: {
    type: 'invoice_item_details',
    invoice_item_details: { proration, invoice_item: 'ii_1' },
    subscription_item_details: null,
  },
})
// Lines as webhook versions before `parent` and `pricing` shape them.
const older = (type: string, proration: boolean, id: string): Line => ({
  type,
  proration,
  price: { id },
})

function invoice(data: readonly Line[], hasMore = false): Stripe.Invoice {
  return { id: 'in_1', lines: { data, has_more: hasMore } } as unknown as Stripe.Invoice
}

beforeEach(() => vi.clearAllMocks())

describe('renewalPriceIds', () => {
  it.each([
    ['prorated invoice items', [invoiceItem('price_a', true), invoiceItem('price_b', true)]],
    ['prorated subscription items', [proratedItem('price_a'), proratedItem('price_b')]],
    ['an invoice item added by hand', [invoiceItem('price_a', false)]],
  ])('reads the renewal line beside %s, wherever it is', async (_label, others) => {
    const line = renewal('price_c')
    expect(await renewalPriceIds(invoice([...others, line]))).toEqual(['price_c'])
    expect(await renewalPriceIds(invoice([line, ...others]))).toEqual(['price_c'])
    expect(listLineItems).not.toHaveBeenCalled()
  })

  it('reads the older line shape', async () => {
    const lines = [
      older('invoiceitem', true, 'price_a'),
      older('subscription', true, 'price_b'),
      older('invoiceitem', false, 'price_x'),
      older('subscription', false, 'price_c'),
    ]
    expect(await renewalPriceIds(invoice(lines))).toEqual(['price_c'])
    expect(await renewalPriceIds(invoice(lines.toReversed()))).toEqual(['price_c'])
  })

  it('reads an expanded price', async () => {
    expect(await renewalPriceIds(invoice([renewal({ id: 'price_c' })]))).toEqual(['price_c'])
  })

  it('answers every renewal price, each once', async () => {
    const lines = [renewal('price_a'), renewal('price_b'), renewal('price_a')]
    expect(await renewalPriceIds(invoice(lines))).toEqual(['price_a', 'price_b'])
  })

  it.each([
    ['only prorations', invoice([invoiceItem('price_a', true), proratedItem('price_b')])],
    ['a renewal line with no price', invoice([{ ...renewal('x'), pricing: null }])],
    ['no lines', invoice([])],
    ['no line list', { id: 'in_1' } as unknown as Stripe.Invoice],
  ])('answers none for %s', async (_label, value) => {
    expect(await renewalPriceIds(value)).toEqual([])
  })

  it('reads every line from Stripe when the event holds only the first ones', async () => {
    listLineItems.mockReturnValueOnce([invoiceItem('price_a', true), renewal('price_c')])
    expect(await renewalPriceIds(invoice([invoiceItem('price_a', true)], true))).toEqual([
      'price_c',
    ])
    expect(listLineItems).toHaveBeenCalledExactlyOnceWith('in_1', { limit: 100 })
  })

  it('fails when those lines cannot be read', async () => {
    listLineItems.mockImplementationOnce(() => {
      throw new Error('try later')
    })
    await expect(renewalPriceIds(invoice([renewal('price_c')], true))).rejects.toThrow('try later')
  })
})
