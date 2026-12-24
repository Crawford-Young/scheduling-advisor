import { z } from 'zod'

/** Real push endpoints run a few hundred characters; this leaves ample room. */
export const MAX_PUSH_ENDPOINT_LENGTH = 2048
/** A P-256 public key is 65 bytes: 87 base64url characters. */
export const MAX_PUSH_P256DH_LENGTH = 128
/** The auth secret is 16 bytes: 22 base64url characters. */
export const MAX_PUSH_AUTH_LENGTH = 64
/** One person's devices: a save past this evicts their oldest. */
export const MAX_PUSH_DEVICES = 10

/** PushSubscription.toJSON() keys are base64url; tolerate trailing padding. */
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/

function base64UrlKey(maxLength: number) {
  return z.string().min(1).max(maxLength).regex(BASE64URL)
}

// The server later POSTs to this endpoint (web-push), so it must be an https
// URL on a DNS host name: no http, no other scheme, no IP literal or localhost.
// Which push services are allowed is not decided here but in
// src/lib/push-endpoint.ts: unsubscribeFromPush parses with this endpoint field
// and must reach a stored row on any host.
export const pushSubscriptionSchema = z.object({
  endpoint: z
    .url({ protocol: /^https$/, hostname: z.regexes.domain })
    .max(MAX_PUSH_ENDPOINT_LENGTH),
  p256dh: base64UrlKey(MAX_PUSH_P256DH_LENGTH),
  auth: base64UrlKey(MAX_PUSH_AUTH_LENGTH),
})

export type PushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>
