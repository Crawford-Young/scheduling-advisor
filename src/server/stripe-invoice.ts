import 'server-only'
import type Stripe from 'stripe'
import { stripe } from '@/lib/stripe'

// A plain module (never 'use server'): what an invoice billed.

// The webhook endpoint's API version decides the payload shape. Before `parent`
// and `pricing`, a line carried its type, its proration flag and its price itself.
type InvoiceLine = Stripe.InvoiceLineItem & {
  readonly type?: string
  readonly proration?: boolean
  readonly price?: { readonly id: string } | null
}

const PAGE_SIZE = 100

/** Whether a line bills the subscription's new period: no proration, no separate invoice item. */
function isRenewalLine(line: InvoiceLine): boolean {
  if (line.parent) {
    const item = line.parent.subscription_item_details
    return item != null && !item.proration
  }
  return line.type !== 'invoiceitem' && !line.proration
}

/** An event holds an invoice's first lines only; the rest are read from Stripe. */
async function allLines(invoice: Stripe.Invoice): Promise<readonly InvoiceLine[]> {
  if (!invoice.lines?.has_more) return invoice.lines?.data ?? []
  const lines: InvoiceLine[] = []
  for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: PAGE_SIZE })) {
    lines.push(line)
  }
  return lines
}

/** The invoice's subscription: under `parent` since API version basil, at the top level before. */
export function invoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
  const ref =
    invoice.parent?.subscription_details?.subscription ??
    (invoice as { subscription?: string | null }).subscription
  if (!ref) return undefined
  return typeof ref === 'string' ? ref : ref.id
}

/**
 * The prices this invoice renewed, each once. A plan change leaves prorated
 * lines on the next renewal, of the old plan and the new one, listed first;
 * those say nothing about the period being paid for. Throws when Stripe cannot
 * be read, so nothing is decided on part of the lines.
 */
export async function renewalPriceIds(invoice: Stripe.Invoice): Promise<string[]> {
  const prices = new Set<string>()
  for (const line of (await allLines(invoice)).filter(isRenewalLine)) {
    const price = line.pricing?.price_details?.price ?? line.price
    if (price) prices.add(typeof price === 'string' ? price : price.id)
  }
  return [...prices]
}
