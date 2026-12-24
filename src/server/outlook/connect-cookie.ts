import { z } from 'zod'
import { pkceChallengeOf, randomToken } from '@/server/oauth/crypto'
import {
  constantTimeEqual,
  openTicket,
  sealTicket,
  ticketKey,
  type TicketKind,
} from '@/server/signed-ticket'

// The connect cookie (cybond-specs#62). A PLAIN server-only module. Starting a
// connect writes the state, nonce and PKCE verifier here, bound to the
// signed-in user; the callback accepts Microsoft's answer only against it, so
// nobody can be made to connect someone else's calendar (login CSRF). The
// caller clears it on every callback: it is good for one answer.

export const CONNECT_COOKIE = '__Host-cy_outlook'
export const CONNECT_TTL_SECONDS = 600

/** `Lax`, not `Strict`: the callback is a cross-site top-level GET. */
export const CONNECT_COOKIE_OPTIONS = Object.freeze({
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  maxAge: CONNECT_TTL_SECONDS,
} as const)

const HKDF_LABEL = 'cybond outlook connect cookie v1'

export interface ConnectTicket {
  readonly userId: string
  readonly state: string
  readonly nonce: string
  readonly verifier: string
  /** Unix seconds. */
  readonly expiresAt: number
}

const CONNECT_KIND: TicketKind<ConnectTicket> = {
  macContext: 'cy_outlook.v1.',
  schema: z.strictObject({
    userId: z.string().min(1),
    state: z.string().min(1),
    nonce: z.string().min(1),
    verifier: z.string().min(1),
    expiresAt: z.number().int(),
  }),
}

export function connectKey(authSecret: string): Buffer {
  return ticketKey(authSecret, HKDF_LABEL)
}

export function newConnectTicket(userId: string, nowSeconds: number): ConnectTicket {
  return {
    userId,
    state: randomToken(),
    nonce: randomToken(),
    verifier: randomToken(),
    expiresAt: nowSeconds + CONNECT_TTL_SECONDS,
  }
}

/** The only part of the verifier that travels through the browser's address bar. */
export function challengeOf(ticket: ConnectTicket): string {
  return pkceChallengeOf(ticket.verifier)
}

export function sealConnect(ticket: ConnectTicket, key: Buffer): string {
  return sealTicket(ticket, key, CONNECT_KIND)
}

export interface OpenConnectArgs {
  readonly key: Buffer
  readonly nowSeconds: number
  /** From `auth()` in the callback. */
  readonly userId: string
  /** The callback's `state` parameter. */
  readonly state: string | null
}

/**
 * The ticket this answer belongs to, or null when the cookie is absent, forged
 * or expired, was issued to another user, or names another state.
 */
export function openConnect(
  value: string | undefined,
  { key, nowSeconds, userId, state }: OpenConnectArgs,
): ConnectTicket | null {
  const ticket = openTicket(value, key, nowSeconds, CONNECT_KIND)
  if (ticket === null || ticket.userId !== userId || state === null) return null
  return constantTimeEqual(Buffer.from(state), Buffer.from(ticket.state)) ? ticket : null
}
