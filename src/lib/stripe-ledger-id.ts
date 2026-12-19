import { createHash } from 'node:crypto'

// Prefixed to the Stripe event id before hashing, so these ids can never share
// a hash input with any other name-based id.
export const STRIPE_LEDGER_ID_NAMESPACE = 'cybond:stripe-webhook-credit:'

const UUID_BYTES = 16
const VERSION_BYTE = 6
const VARIANT_BYTE = 8
const VERSION_8 = 0x80
const VARIANT_RFC = 0x80
const LOW_NIBBLE = 0x0f
const LOW_SIX_BITS = 0x3f

// The token_ledger id of the credit a Stripe event pays out: a name-based uuid
// (RFC 9562 version 8, SHA-256) of the event id. The same event always maps to
// the same row, so an insert with `onConflictDoNothing()` makes a redelivered or
// resent event credit at most once, with no extra column or table.
export function stripeEventLedgerId(eventId: string): string {
  const bytes = createHash('sha256')
    .update(STRIPE_LEDGER_ID_NAMESPACE + eventId)
    .digest()
    .subarray(0, UUID_BYTES)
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
