import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { McpScope } from '@/server/mcp/actor'
import { OAUTH_SCOPES } from './config'

// The consent cookie (cybond-specs#37, design note §2.3, §11 "Consent CSRF").
// A PLAIN server-only module. GET /oauth/authorize validates the request and
// writes it here, bound to the signed-in user; the consent page and the
// decide action read it back and trust nothing else. It is HMAC-SHA256 signed
// with a key HKDF-derived from AUTH_SECRET under a fixed label (owner ruling:
// no new env var), so a cookie cannot be forged, edited, or moved between
// users, and it lives ten minutes. The nonce is echoed by the consent form.

export const CONSENT_COOKIE = '__Host-cy_authz'
export const CONSENT_TTL_SECONDS = 600

/** `cookies().set` options; `__Host-` demands Secure, Path=/ and no Domain. */
export const CONSENT_COOKIE_OPTIONS = Object.freeze({
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
} as const)

const KEY_BYTES = 32
const NONCE_BYTES = 16
const HKDF_SALT = 'cybond'
const HKDF_LABEL = 'cybond oauth consent cookie v1'
/** Domain separation: the MAC covers this prefix, so no other HMAC use can collide. */
const MAC_CONTEXT = 'cy_authz.v1.'

export interface AuthorizationRequest {
  readonly clientId: string
  /** Matched exactly against the client's registered list. */
  readonly redirectUri: string
  readonly codeChallenge: string
  readonly scopes: readonly McpScope[]
  /** Always MCP_RESOURCE: the only resource this AS issues for. */
  readonly resource: string
  readonly state: string | null
}

export interface ConsentTicket extends AuthorizationRequest {
  /** The auth() user the request was issued to. */
  readonly userId: string
  /** Echoed by the consent form. */
  readonly nonce: string
  /** Unix seconds. */
  readonly expiresAt: number
}

const scopeSchema = z.enum(OAUTH_SCOPES as [McpScope, ...McpScope[]])

const ticketSchema = z.strictObject({
  clientId: z.string().min(1),
  redirectUri: z.string().min(1),
  codeChallenge: z.string().min(1),
  scopes: z.array(scopeSchema).min(1),
  resource: z.string().min(1),
  state: z.string().nullable(),
  userId: z.string().min(1),
  nonce: z.string().min(1),
  expiresAt: z.number().int(),
})

export function consentKey(authSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', authSecret, HKDF_SALT, HKDF_LABEL, KEY_BYTES))
}

export function newConsentTicket(
  request: AuthorizationRequest,
  userId: string,
  nowSeconds: number,
): ConsentTicket {
  return {
    ...request,
    userId,
    nonce: randomBytes(NONCE_BYTES).toString('base64url'),
    expiresAt: nowSeconds + CONSENT_TTL_SECONDS,
  }
}

function macOf(body: string, key: Buffer): Buffer {
  return createHmac('sha256', key).update(`${MAC_CONTEXT}${body}`).digest()
}

function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}

export function sealConsent(ticket: ConsentTicket, key: Buffer): string {
  const body = Buffer.from(JSON.stringify(ticket)).toString('base64url')
  return `${body}.${macOf(body, key).toString('base64url')}`
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The ticket, or null when absent, malformed, forged or expired. */
export function openConsent(
  value: string | undefined,
  key: Buffer,
  nowSeconds: number,
): ConsentTicket | null {
  const parts = (value ?? '').split('.')
  if (parts.length !== 2) return null
  const [body, mac] = parts as [string, string]
  if (!constantTimeEqual(Buffer.from(mac, 'base64url'), macOf(body, key))) return null
  const parsed = ticketSchema.safeParse(parsedJson(Buffer.from(body, 'base64url').toString()))
  if (!parsed.success || parsed.data.expiresAt <= nowSeconds) return null
  return parsed.data
}

export function nonceMatches(ticket: ConsentTicket, nonce: string): boolean {
  return constantTimeEqual(Buffer.from(nonce), Buffer.from(ticket.nonce))
}

/** The Set-Cookie value a route handler sends with its own Response. */
export function consentCookieHeader(value: string): string {
  return `${CONSENT_COOKIE}=${value}; Path=/; Max-Age=${CONSENT_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`
}
