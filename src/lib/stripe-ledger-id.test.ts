import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  STRIPE_LEDGER_ID_NAMESPACE,
  stripeEventLedgerId,
  stripeObjectLedgerId,
  stripeRefundLedgerId,
} from './stripe-ledger-id'

// 8-4-4-4-12 hex, version nibble 8 (RFC 9562 custom, name-based SHA-256),
// variant bits 10 (RFC 4122 / 9562).
const UUID_V8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('stripeEventLedgerId', () => {
  it('is a version 8, RFC variant uuid', () => {
    expect(stripeEventLedgerId('evt_1')).toMatch(UUID_V8)
  })

  it('gives the same id for the same Stripe event', () => {
    expect(stripeEventLedgerId('evt_1')).toBe(stripeEventLedgerId('evt_1'))
  })

  it('gives different ids for different Stripe events', () => {
    expect(stripeEventLedgerId('evt_1')).not.toBe(stripeEventLedgerId('evt_2'))
  })

  it('takes its bits from a SHA-256 of the namespaced event id', () => {
    const digest = createHash('sha256')
      .update(STRIPE_LEDGER_ID_NAMESPACE + 'evt_1')
      .digest('hex')
    const hex = stripeEventLedgerId('evt_1').replaceAll('-', '')
    // Every nibble but the version (index 12) and the variant's top bits
    // (index 16) is the digest's.
    for (let i = 0; i < 32; i++) {
      if (i === 12 || i === 16) continue
      expect(hex[i]).toBe(digest[i])
    }
    expect(Number.parseInt(hex[16]!, 16) & 0b0011).toBe(Number.parseInt(digest[16]!, 16) & 0b0011)
  })
})

describe('stripeObjectLedgerId', () => {
  it('is a version 8, RFC variant uuid', () => {
    expect(stripeObjectLedgerId('invoice.paid', 'in_1')).toMatch(UUID_V8)
  })

  it('is fixed: stored credits carry these ids', () => {
    expect(stripeObjectLedgerId('invoice.paid', 'in_1')).toBe(
      '38acb03d-b9e4-8093-a3b5-dd4a07e9670d',
    )
    expect(stripeEventLedgerId('evt_1')).toBe('86cbb86e-94c2-8a15-b731-4a21265a5543')
  })

  it('differs by object, by event type and from the id of an event', () => {
    const ids = [
      stripeObjectLedgerId('invoice.paid', 'in_1'),
      stripeObjectLedgerId('invoice.paid', 'in_2'),
      stripeObjectLedgerId('checkout.session.completed', 'in_1'),
      stripeEventLedgerId('in_1'),
      stripeEventLedgerId('invoice.paid:in_1'),
    ]
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('stripeRefundLedgerId', () => {
  const credit = stripeObjectLedgerId('invoice.paid', 'in_1')

  it('is a version 8, RFC variant uuid, one per credit and never the credit itself', () => {
    expect(stripeRefundLedgerId(credit)).toMatch(UUID_V8)
    expect(stripeRefundLedgerId(credit)).toBe(stripeRefundLedgerId(credit))
    expect(stripeRefundLedgerId(credit)).not.toBe(credit)
    expect(stripeRefundLedgerId(credit)).not.toBe(
      stripeRefundLedgerId(stripeObjectLedgerId('invoice.paid', 'in_2')),
    )
  })

  it('is fixed: stored rows carry these ids', () => {
    expect(stripeRefundLedgerId(credit)).toBe('89ca0eba-1f9d-820c-ba5f-548c64601238')
  })
})
