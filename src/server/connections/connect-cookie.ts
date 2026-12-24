import { z } from 'zod'
import type { ConnectionProvider } from '@/lib/connections'
import { pkceChallengeOf, randomToken } from '@/server/oauth/crypto'
import {
  constantTimeEqual,
  openTicket,
  sealTicket,
  ticketKey,
  type TicketKind,
} from '@/server/signed-ticket'

// The connect cookie (cybond-specs#62, #63), one per provider. A PLAIN
// server-only module. Starting a connect writes the state, nonce and PKCE
// verifier here, bound to the signed-in user; the callback accepts the
// provider's answer only against it, so nobody can be made to connect someone
// else's calendar (login CSRF). The callback clears it with its answer, so it is
// good for one. A ticket for one provider never opens for another.

export const CONNECT_TTL_SECONDS = 600

/** `Lax`, not `Strict`: the callback is a cross-site top-level GET. */
export const CONNECT_COOKIE_OPTIONS = Object.freeze({
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  maxAge: CONNECT_TTL_SECONDS,
} as const)

export interface ConnectTicket {
  readonly userId: string
  readonly state: string
  readonly nonce: string
  readonly verifier: string
  /** The page of this app to go back to: resolve it against our own origin, never send it bare. */
  readonly returnTo: string
  /** Unix seconds. */
  readonly expiresAt: number
}

const ticketSchema: z.ZodType<ConnectTicket> = z.strictObject({
  userId: z.string().min(1),
  state: z.string().min(1),
  nonce: z.string().min(1),
  verifier: z.string().min(1),
  returnTo: z.string().min(1),
  expiresAt: z.number().int(),
})

const kindOf = (provider: ConnectionProvider): TicketKind<ConnectTicket> => ({
  macContext: `cy_${provider}.v1.`,
  schema: ticketSchema,
})

export const connectCookieName = (provider: ConnectionProvider): string => `__Host-cy_${provider}`

export function connectKey(authSecret: string, provider: ConnectionProvider): Buffer {
  return ticketKey(authSecret, `cybond ${provider} connect cookie v1`)
}

export interface ConnectTicketArgs {
  readonly userId: string
  readonly returnTo: string
  readonly nowSeconds: number
}

export function newConnectTicket({
  userId,
  returnTo,
  nowSeconds,
}: ConnectTicketArgs): ConnectTicket {
  return {
    userId,
    state: randomToken(),
    nonce: randomToken(),
    verifier: randomToken(),
    returnTo,
    expiresAt: nowSeconds + CONNECT_TTL_SECONDS,
  }
}

/** The only part of the verifier that travels through the browser's address bar. */
export function challengeOf(ticket: ConnectTicket): string {
  return pkceChallengeOf(ticket.verifier)
}

export function sealConnect(
  ticket: ConnectTicket,
  provider: ConnectionProvider,
  key: Buffer,
): string {
  return sealTicket(ticket, key, kindOf(provider))
}

export interface OpenConnectArgs {
  readonly provider: ConnectionProvider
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
  { provider, key, nowSeconds, userId, state }: OpenConnectArgs,
): ConnectTicket | null {
  const ticket = openTicket(value, key, nowSeconds, kindOf(provider))
  if (ticket === null || ticket.userId !== userId || state === null) return null
  return constantTimeEqual(Buffer.from(state), Buffer.from(ticket.state)) ? ticket : null
}
