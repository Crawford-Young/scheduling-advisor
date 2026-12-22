import { z } from 'zod'
import { OutlookError, microsoftReasonOf } from '@/lib/outlook-error'
import {
  CALENDAR_SCOPE,
  OUTLOOK_SCOPES,
  outlookAuthorizeUrl,
  outlookRedirectUri,
  outlookTokenUrl,
  type OutlookCredentials,
} from './config'
import { challengeOf, type ConnectTicket } from './connect-cookie'
import { callMicrosoft } from './http'

// The Microsoft sign-in for a calendar connection (cybond-specs#62): code flow
// with PKCE, never an Auth.js provider, so connecting a calendar cannot sign
// anyone in or link a login. A PLAIN server-only module, never 'use server':
// it returns live tokens. Every secret goes in a POST body. The caller encrypts
// both tokens before they are stored.

const MS_PER_SECOND = 1000
const JWT_PARTS = 3
const SCOPE_PREFIX = 'https://graph.microsoft.com/'

export interface OutlookTokens {
  readonly accessToken: string
  /** Microsoft rotates it: store the one returned by every exchange and refresh. */
  readonly refreshToken: string
  readonly expiresAt: Date
}

export interface OutlookAccount {
  /** Stable for this person in this app; never their email, which can change hands. */
  readonly id: string
  /** For display only. */
  readonly email: string | null
}

/**
 * Why a connect ended without a calendar. `cancelled`: they said no.
 * `admin-approval`: their organization must allow the app first. `no-access`:
 * they agreed to less than the import needs. `expired`: the code was no longer
 * good. `failed`: anything else Microsoft said.
 */
export type ConnectRefusal = 'cancelled' | 'admin-approval' | 'no-access' | 'expired' | 'failed'

export interface Connected {
  readonly kind: 'connected'
  readonly tokens: OutlookTokens
  readonly account: OutlookAccount
}
export interface ConnectRefused {
  readonly kind: 'refused'
  readonly reason: ConnectRefusal
}
export type ConnectResult = Connected | ConnectRefused

export interface Refreshed {
  readonly kind: 'refreshed'
  readonly tokens: OutlookTokens
}
/** The grant is gone (revoked, expired, or new consent is needed): the person connects again. */
export interface ReconnectNeeded {
  readonly kind: 'reconnect'
}
export type RefreshResult = Refreshed | ReconnectNeeded

/** Entra's codes for "an administrator has to approve this app". */
const ADMIN_APPROVAL = /\bAADSTS(?:90094|90095|90097)\b/
/** A code already spent or too old, or a refresh token that is gone. */
const INVALID_GRANT = 'invalid_grant'
/** OAuth errors that only the person can clear, by connecting again. */
const RECONNECT_ERRORS: ReadonlySet<string> = new Set([
  INVALID_GRANT,
  'interaction_required',
  'login_required',
  'consent_required',
])

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().positive(),
  scope: z.string(),
  id_token: z.string().optional(),
})
type TokenAnswer = z.infer<typeof tokenSchema>

const errorSchema = z.object({ error: z.string(), error_description: z.string().optional() })
type ErrorAnswer = z.infer<typeof errorSchema>

const claimsSchema = z.object({
  aud: z.string(),
  iss: z.string(),
  exp: z.number(),
  nonce: z.string(),
  sub: z.string().min(1),
  // Any GUID: the versions and variants RFC 9562 allows are not a promise Microsoft makes.
  tid: z.guid(),
  email: z.string().optional(),
})

/** Where to send the browser. It carries the state, nonce and PKCE challenge, and no secret. */
export function connectUrl(clientId: string, ticket: ConnectTicket): string {
  const url = new URL(outlookAuthorizeUrl())
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    response_mode: 'query',
    redirect_uri: outlookRedirectUri(),
    scope: OUTLOOK_SCOPES.join(' '),
    state: ticket.state,
    nonce: ticket.nonce,
    code_challenge: challengeOf(ticket),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString()
  return url.href
}

/** Reads the `error` and `error_description` Microsoft sends to the callback instead of a code. */
export function connectRefusalOf(error: string, description: string | null): ConnectRefusal {
  if (ADMIN_APPROVAL.test(description ?? '')) return 'admin-approval'
  return error === 'access_denied' ? 'cancelled' : 'failed'
}

type TokenOutcome =
  { readonly answer: TokenAnswer } | { readonly error: ErrorAnswer; readonly status: number }

async function postToken(
  { clientId, clientSecret }: OutlookCredentials,
  grant: Readonly<Record<string, string>>,
): Promise<TokenOutcome> {
  const { ok, status, body } = await callMicrosoft('token', outlookTokenUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      ...grant,
      client_id: clientId,
      client_secret: clientSecret,
      scope: OUTLOOK_SCOPES.join(' '),
    }).toString(),
  })
  if (ok) {
    const answer = tokenSchema.safeParse(body)
    if (!answer.success) throw new OutlookError('token', 'malformed', status)
    return { answer: answer.data }
  }
  const error = errorSchema.safeParse(body)
  if (!error.success) throw new OutlookError('token', 'malformed', status)
  return { error: error.data, status }
}

/** Not the person's to clear (a bad secret, an outage): thrown, so nothing is disconnected. */
function tokenFault(error: ErrorAnswer, status: number): OutlookError {
  return new OutlookError('token', microsoftReasonOf(error.error), status)
}

function hasCalendarScope(scope: string): boolean {
  const wanted = CALENDAR_SCOPE.slice(SCOPE_PREFIX.length).toLowerCase()
  return scope
    .toLowerCase()
    .split(' ')
    .some((granted) => granted.replace(SCOPE_PREFIX, '') === wanted)
}

function tokensOf(answer: TokenAnswer, refreshToken: string, now: Date): OutlookTokens {
  return {
    accessToken: answer.access_token,
    refreshToken,
    expiresAt: new Date(now.getTime() + answer.expires_in * MS_PER_SECOND),
  }
}

function claimsOf(idToken: string): z.infer<typeof claimsSchema> | null {
  const parts = idToken.split('.')
  if (parts.length !== JWT_PARTS) return null
  try {
    return claimsSchema.parse(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()))
  } catch {
    return null
  }
}

/**
 * Who connected. The ID token came straight from the token endpoint over TLS,
 * so its signature adds nothing (OpenID Connect Core 3.1.3.7); who it is for,
 * who issued it, its nonce and its expiry are still checked.
 */
function accountOf(
  idToken: string | undefined,
  { clientId, nonce, now }: { clientId: string; nonce: string; now: Date },
): OutlookAccount {
  const claims = claimsOf(idToken ?? '')
  const valid =
    claims !== null &&
    claims.aud === clientId &&
    claims.nonce === nonce &&
    claims.iss === `https://login.microsoftonline.com/${claims.tid}/v2.0` &&
    claims.exp * MS_PER_SECOND > now.getTime()
  if (!valid) throw new OutlookError('token', 'malformed')
  return { id: `${claims.tid}.${claims.sub}`, email: claims.email ?? null }
}

export interface ExchangeArgs {
  readonly credentials: OutlookCredentials
  readonly code: string
  /** The opened connect ticket: `openConnect` has already matched the state and the user. */
  readonly ticket: ConnectTicket
  readonly now: Date
}

export async function exchangeCode({
  credentials,
  code,
  ticket,
  now,
}: ExchangeArgs): Promise<ConnectResult> {
  const outcome = await postToken(credentials, {
    grant_type: 'authorization_code',
    code,
    code_verifier: ticket.verifier,
    redirect_uri: outlookRedirectUri(),
  })
  if ('error' in outcome) {
    const { error, status } = outcome
    if (ADMIN_APPROVAL.test(error.error_description ?? '')) {
      return { kind: 'refused', reason: 'admin-approval' }
    }
    if (error.error === INVALID_GRANT) return { kind: 'refused', reason: 'expired' }
    // Their account wants more than this sign-in gave: trying the same again changes nothing.
    if (RECONNECT_ERRORS.has(error.error)) return { kind: 'refused', reason: 'failed' }
    throw tokenFault(error, status)
  }
  const { answer } = outcome
  const account = accountOf(answer.id_token, {
    clientId: credentials.clientId,
    nonce: ticket.nonce,
    now,
  })
  if (!answer.refresh_token || !hasCalendarScope(answer.scope)) {
    return { kind: 'refused', reason: 'no-access' }
  }
  return { kind: 'connected', tokens: tokensOf(answer, answer.refresh_token, now), account }
}

export interface RefreshArgs {
  readonly credentials: OutlookCredentials
  readonly refreshToken: string
  readonly now: Date
}

/** New tokens for a stored refresh token. The caller saves both, every time. */
export async function refreshTokens({
  credentials,
  refreshToken,
  now,
}: RefreshArgs): Promise<RefreshResult> {
  const outcome = await postToken(credentials, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })
  if ('error' in outcome) {
    if (RECONNECT_ERRORS.has(outcome.error.error)) return { kind: 'reconnect' }
    throw tokenFault(outcome.error, outcome.status)
  }
  const { answer } = outcome
  if (!hasCalendarScope(answer.scope)) return { kind: 'reconnect' }
  // RFC 6749 §6: with no new refresh token, the old one stays good.
  return {
    kind: 'refreshed',
    tokens: tokensOf(answer, answer.refresh_token ?? refreshToken, now),
  }
}
