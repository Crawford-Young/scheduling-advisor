import { createHash } from 'node:crypto'

// Prefixed to the Stripe event id before hashing, so these ids can never share
// a hash input with any other name-based id.
export const STRIPE_LEDGER_ID_NAMESPACE = 'cybond:stripe-webhook-credit:'
const OBJECT_NAMESPACE = 'cybond:stripe-object-credit:'
const REFUND_NAMESPACE = 'cybond:stripe-refund:'

const UUID_BYTES = 16
const VERSION_BYTE = 6
const VARIANT_BYTE = 8
const VERSION_8 = 0x80
const VARIANT_RFC = 0x80
const LOW_NIBBLE = 0x0f
const LOW_SIX_BITS = 0x3f

// A name-based uuid (RFC 9562 version 8, SHA-256).
function nameUuid(name: string): string {
  const bytes = createHash('sha256').update(name).digest().subarray(0, UUID_BYTES)
  bytes[VERSION_BYTE] = (bytes[VERSION_BYTE]! & LOW_NIBBLE) | VERSION_8
  bytes[VARIANT_BYTE] = (bytes[VARIANT_BYTE]! & LOW_SIX_BITS) | VARIANT_RFC
  const hex = bytes.toString('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-')
}

/**
 * The token_ledger id of the credit a Stripe payment pays out: the event type
 * and its object (a checkout session or an invoice), so every delivery of every
 * event about one payment maps to one row.
 */
export function stripeObjectLedgerId(eventType: string, objectId: string): string {
  return nameUuid(`${OBJECT_NAMESPACE}${eventType}:${objectId}`)
}

/** The id older credits carry, from the event id alone. Only read, to find them. */
export function stripeEventLedgerId(eventId: string): string {
  return nameUuid(STRIPE_LEDGER_ID_NAMESPACE + eventId)
}

/** The id of the row that takes a credit back, one per credit, whatever took the money. */
export function stripeRefundLedgerId(creditId: string): string {
  return nameUuid(REFUND_NAMESPACE + creditId)
}
