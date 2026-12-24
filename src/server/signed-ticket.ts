import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import type { z } from 'zod'

// A short-lived server-written ticket a browser holds in a cookie: JSON signed
// with HMAC-SHA256 under a key derived from AUTH_SECRET. A PLAIN server-only
// module. Each use has its own HKDF label and MAC context, so a ticket of one
// kind never opens as another. Signed, not encrypted: the holder can read it.

const KEY_BYTES = 32
const HKDF_SALT = 'cybond'

export interface TicketKind<T extends { readonly expiresAt: number }> {
  /** Prefixed to what the MAC covers. */
  readonly macContext: string
  /** `expiresAt` is unix seconds. */
  readonly schema: z.ZodType<T>
}

export function ticketKey(authSecret: string, label: string): Buffer {
  return Buffer.from(hkdfSync('sha256', authSecret, HKDF_SALT, label, KEY_BYTES))
}

export function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}

function macOf(body: string, key: Buffer, context: string): Buffer {
  return createHmac('sha256', key).update(`${context}${body}`).digest()
}

export function sealTicket<T extends { readonly expiresAt: number }>(
  ticket: T,
  key: Buffer,
  { macContext }: TicketKind<T>,
): string {
  const body = Buffer.from(JSON.stringify(ticket)).toString('base64url')
  return `${body}.${macOf(body, key, macContext).toString('base64url')}`
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The ticket, or null when absent, malformed, forged or expired. */
export function openTicket<T extends { readonly expiresAt: number }>(
  value: string | undefined,
  key: Buffer,
  nowSeconds: number,
  { macContext, schema }: TicketKind<T>,
): T | null {
  const parts = (value ?? '').split('.')
  if (parts.length !== 2) return null
  const [body, mac] = parts as [string, string]
  if (!constantTimeEqual(Buffer.from(mac, 'base64url'), macOf(body, key, macContext))) return null
  const parsed = schema.safeParse(parsedJson(Buffer.from(body, 'base64url').toString()))
  if (!parsed.success || parsed.data.expiresAt <= nowSeconds) return null
  return parsed.data
}
