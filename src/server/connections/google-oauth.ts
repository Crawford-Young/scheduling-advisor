import { z } from 'zod'
import { env } from '@/env'
import type { GoogleConnectRefusal } from '@/lib/connections'
import { hasCalendarScopes } from '@/lib/google-calendar-scopes'
import { logger } from '@/lib/logger'
import { googleAuthorizeUrl, googleTokenUrl } from '@/server/services/impl/google-api-root'
import { challengeOf, type ConnectTicket } from './connect-cookie'
import type { RevocableGrant } from './store'
import { claimsOf } from './id-token'

// The Google consent for a calendar connection (cybond-specs#63): code flow with
// PKCE, never an Auth.js provider, so connecting a calendar cannot sign anyone
// in or link a login. A PLAIN server-only module, never 'use server': it returns
// live tokens. Every secret goes in a POST body.

const CALLBACK_PATH = '/api/connect/google/callback'
const ISSUERS: readonly string[] = ['https://accounts.google.com', 'accounts.google.com']
const TIMEOUT_MS = 20_000
const MS_PER_SECOND = 1000
/** A code already spent or too old, or a grant that has ended. */
const INVALID_GRANT = 'invalid_grant'

/** Registered with Google, and sent on both legs: the two must match exactly. */
export function googleRedirectUri(): string {
  return new URL(CALLBACK_PATH, env.NEXT_PUBLIC_APP_URL).href
}

/** Where to send the browser. It carries the state, nonce and PKCE challenge, and no secret. */
export function googleConnectUrl(ticket: ConnectTicket, scope: string): string {
  const url = new URL(googleAuthorizeUrl())
  url.search = new URLSearchParams({
    client_id: env.AUTH_GOOGLE_ID,
    response_type: 'code',
    redirect_uri: googleRedirectUri(),
    scope,
    state: ticket.state,
    nonce: ticket.nonce,
    code_challenge: challengeOf(ticket),
    code_challenge_method: 'S256',
    // A refresh token comes only with both of these.
    access_type: 'offline',
    prompt: 'select_account consent',
    include_granted_scopes: 'true',
  }).toString()
  return url.href
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  scope: z.string(),
  id_token: z.string(),
})

const errorSchema = z.object({ error: z.string() })

const claimsSchema = z.object({
  aud: z.string(),
  iss: z.string(),
  exp: z.number(),
  nonce: z.string(),
  sub: z.string().min(1),
})

export interface GoogleGrant {
  /** Google's stable id for the account, the same one a sign-in stores. */
  readonly providerAccountId: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiresAt: Date
  readonly scopes: string
}

interface GrantedExchange {
  readonly grant: GoogleGrant
}

interface RefusedExchange {
  readonly refused: GoogleConnectRefusal
  /** What Google granted all the same, for the caller to hand back. */
  readonly unwanted?: RevocableGrant
  /** Google may have granted something that names no account to hand it back for. */
  readonly mayRemain?: true
}

export type GoogleExchange = GrantedExchange | RefusedExchange

export interface GoogleExchangeArgs {
  readonly code: string
  /** The opened connect ticket: `openConnect` has already matched the state and the user. */
  readonly ticket: ConnectTicket
  readonly now: Date
}

/** What went wrong, for the log: never Google's message, a URL, the code or a token. */
type Fault = 'network' | 'http' | 'malformed' | 'id-token'

function failed(fault: Fault, httpStatus?: number): RefusedExchange {
  logger.error({ fault, httpStatus }, 'Google Calendar connect failed')
  return { refused: 'failed' }
}

/** A fault after Google accepted the code. */
const failedAfterGrant = (fault: Fault, httpStatus: number): RefusedExchange => ({
  ...failed(fault, httpStatus),
  mayRemain: true,
})

interface TokenResponse {
  readonly ok: boolean
  readonly status: number
  /** The parsed JSON body, or null when it is not JSON. */
  readonly body: unknown
}

/** Null when there was no answer. A redirect is refused, so the client secret reaches no second host. */
async function postToken(fields: Readonly<Record<string, string>>): Promise<TokenResponse | null> {
  try {
    const response = await fetch(googleTokenUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...fields,
        client_id: env.AUTH_GOOGLE_ID,
        client_secret: env.AUTH_GOOGLE_SECRET,
      }).toString(),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const { ok, status } = response
    return { ok, status, body: await response.json().catch(() => null) }
  } catch {
    return null
  }
}

const isInvalidGrant = (body: unknown): boolean =>
  errorSchema.safeParse(body).data?.error === INVALID_GRANT

/** The Google account the ID token names, or null when the token is not for this connect. */
function subjectOf(idToken: string, { ticket, now }: GoogleExchangeArgs): string | null {
  const claims = claimsOf(idToken, claimsSchema)
  const valid =
    claims !== null &&
    claims.aud === env.AUTH_GOOGLE_ID &&
    ISSUERS.includes(claims.iss) &&
    claims.nonce === ticket.nonce &&
    claims.exp * MS_PER_SECOND > now.getTime()
  return valid ? claims.sub : null
}

/** Trades the callback's code for tokens. A refusal is the person's to clear, and never throws. */
export async function exchangeGoogleCode(args: GoogleExchangeArgs): Promise<GoogleExchange> {
  const response = await postToken({
    grant_type: 'authorization_code',
    code: args.code,
    code_verifier: args.ticket.verifier,
    redirect_uri: googleRedirectUri(),
  })
  if (response === null) return failed('network')
  const { ok, status, body } = response
  if (!ok) {
    return isInvalidGrant(body) ? { refused: 'expired' } : failed('http', status)
  }
  const answer = tokenSchema.safeParse(body)
  if (!answer.success) return failedAfterGrant('malformed', status)
  const { access_token, refresh_token, expires_in, scope, id_token } = answer.data
  const providerAccountId = subjectOf(id_token, args)
  if (providerAccountId === null) return failedAfterGrant('id-token', status)
  if (refresh_token === undefined || !hasCalendarScopes(scope)) {
    const token = refresh_token ?? access_token
    return { refused: 'no-access', unwanted: { providerAccountId, tokens: [{ token }] } }
  }
  return {
    grant: {
      providerAccountId,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresAt: new Date(args.now.getTime() + expires_in * MS_PER_SECOND),
      scopes: scope,
    },
  }
}

/**
 * Whether Google still honours a grant: a revoke for the same Google account ends
 * every grant of it, one given a moment ago too. Throws when Google does not say.
 */
export async function isGrantLive(refreshToken: string): Promise<boolean> {
  const response = await postToken({ grant_type: 'refresh_token', refresh_token: refreshToken })
  if (response?.ok) return true
  if (isInvalidGrant(response?.body)) return false
  throw new Error(`Google did not confirm a grant (HTTP ${response?.status ?? 'no answer'})`)
}
