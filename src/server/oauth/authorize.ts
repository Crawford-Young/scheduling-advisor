import { CHOOSE_ACCOUNT, LOGIN_ACCOUNT_PARAM } from '@/lib/login-callback'
import type { RateLimitOutcome } from '@/lib/rate-limit-guard'
import { ISSUER, MAX_CLIENT_ID_LENGTH, type OAuthScope } from './config'
import {
  consentCookieHeader,
  newConsentTicket,
  sealConsent,
  type AuthorizationRequest,
} from './consent-cookie'
import { isCodeChallenge } from './crypto'
import { isClientRedirect, namesResourceOf, resourceOf, scopesAskedBy } from './first-party-clients'
import type { OAuthClient } from './store'

// GET /oauth/authorize (cybond-specs#37, design note §2.3, §10, §11). A PLAIN
// server-only module; the route file only wires its dependencies. The order is
// fixed: (1) client and exact redirect URI; until both are proven every
// failure is an error PAGE with no Location header, never a redirect to a URI
// nobody registered. (2) Every other check redirects to that URI with error,
// state and iss. (3) Signed out → /login with a callbackUrl back here.
// (4) The per-IP limiter (fail closed). (5) The signed consent cookie, then consent.
// Every Location on this host is a bare path, never built from the request's
// host: the browser resolves it against the origin it is on, which is the one
// the `__Host-` cookie was just set for (an absolute ISSUER sent dev, e2e and
// any alias host to production without the cookie).

export const MAX_STATE_LENGTH = 512
/** Browsers drop a cookie over 4096 bytes with its attributes; stay well clear. */
export const MAX_CONSENT_COOKIE_LENGTH = 3800

const HTTP_SEE_OTHER = 303
const HTTP_BAD_REQUEST = 400
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVICE_UNAVAILABLE = 503
/** RFC 6749 §4.1.2.1: VSCHAR, printable ASCII. */
const STATE_CHARS = /^[\x20-\x7e]+$/

export interface AuthorizeDeps {
  /** Registered or CIMD client by id: the CIMD-aware lookup plugs in here. */
  readonly resolveClient: (clientId: string) => Promise<OAuthClient | null>
  /** The auth() user, or null when signed out. */
  readonly sessionUserId: () => Promise<string | null>
  /**
   * The page's limiter on the caller's IP, fail closed (§9). Never per user:
   * a cross-site page can navigate a signed-in person here at will, so only
   * the consent decision spends the per-user `oauth-az:u:` bucket.
   */
  readonly rateLimit: () => Promise<RateLimitOutcome>
  readonly consentKey: Buffer
  readonly nowSeconds: () => number
}

type AuthorizeErrorCode =
  'invalid_request' | 'unsupported_response_type' | 'invalid_scope' | 'invalid_target'

interface PageError {
  readonly status: number
  readonly message: string
}

const NOT_REGISTERED: PageError = {
  status: HTTP_BAD_REQUEST,
  message:
    "The app that sent you here isn't registered with Cybond, or asked to send you back somewhere it didn't register. Nothing was shared. Go back to the app and try connecting again.",
}
const TOO_MANY: PageError = {
  status: HTTP_TOO_MANY_REQUESTS,
  message: 'Too many connection attempts. Wait a few minutes, then try again from the app.',
}
const UNAVAILABLE: PageError = {
  status: HTTP_SERVICE_UNAVAILABLE,
  message: "Connecting apps isn't available right now. Try again from the app in a little while.",
}

/** A fixed page: no request input is ever written into it. */
function errorPage({ status, message }: PageError): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Can't connect this app | Cybond</title></head>
<body><main><h1>Can't connect this app</h1><p>${message}</p><p><a href="/">Go to Cybond</a></p></main></body></html>`
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function seeOther(location: string, setCookie?: string): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' })
  if (setCookie) headers.set('Set-Cookie', setCookie)
  return new Response(null, { status: HTTP_SEE_OTHER, headers })
}

/**
 * The authorization response URL: the registered URI with its own query
 * kept, plus the given parameters, `state` when there is one, and `iss`
 * (RFC 9207) so a client can detect a mix-up.
 */
export function authorizationResponseUrl(
  redirectUri: string,
  params: Readonly<Record<string, string>>,
  state: string | null,
): string {
  const url = new URL(redirectUri)
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
  if (state !== null) url.searchParams.set('state', state)
  url.searchParams.set('iss', ISSUER)
  return url.href
}

/** One value, or null when absent or repeated (RFC 6749 §3.1). */
function single(query: URLSearchParams, name: string): string | null {
  const values = query.getAll(name)
  return values.length === 1 ? values[0]! : null
}

function isRepeated(query: URLSearchParams): boolean {
  const names = [...query.keys()]
  return new Set(names).size !== names.length
}

/** MCP_RESOURCE, with scheme and host in any case (URL lowercases them). */
function validState(value: string | null): string | null {
  if (value === null || value.length > MAX_STATE_LENGTH || !STATE_CHARS.test(value)) return null
  return value
}

type CheckResult =
  | { readonly ok: true; readonly scopes: OAuthScope[] }
  | { readonly ok: false; readonly error: AuthorizeErrorCode }

/** The scopes asked for, on the client's own terms (first-party-clients.ts), or the error. */
function checkParameters(query: URLSearchParams, clientId: string, stateOk: boolean): CheckResult {
  const fail = (error: AuthorizeErrorCode): CheckResult => ({ ok: false, error })
  if (isRepeated(query) || !stateOk) return fail('invalid_request')
  const responseType = query.get('response_type')
  if (responseType === null) return fail('invalid_request')
  if (responseType !== 'code') return fail('unsupported_response_type')
  if (query.get('code_challenge_method') !== 'S256') return fail('invalid_request')
  if (!isCodeChallenge(query.get('code_challenge') ?? '')) return fail('invalid_request')
  const scopes = scopesAskedBy(clientId, query.get('scope'))
  if (scopes === null) return fail('invalid_scope')
  const resource = query.get('resource')
  if (resource !== null && !namesResourceOf(clientId, resource)) return fail('invalid_target')
  return { ok: true, scopes }
}

async function provenClient(
  query: URLSearchParams,
  resolveClient: AuthorizeDeps['resolveClient'],
): Promise<{ readonly client: OAuthClient; readonly redirectUri: string } | null> {
  const clientId = single(query, 'client_id')
  const redirectUri = single(query, 'redirect_uri')
  if (clientId === null || redirectUri === null || clientId.length > MAX_CLIENT_ID_LENGTH) {
    return null
  }
  const client = await resolveClient(clientId)
  if (!client || !isClientRedirect(client, redirectUri)) return null
  return { client, redirectUri }
}

/** The login page, then the authorize request `query` spells. */
function loginThenAuthorize(
  query: URLSearchParams,
  extra: Readonly<Record<string, string>> = {},
): string {
  // Re-serialised: every `/`, `:` and `\` in a value is percent-encoded, so
  // the callbackUrl passes /login's open-redirect rule (`loginCallbackTarget`).
  const callback = `/oauth/authorize?${new URLSearchParams(query).toString()}`
  return `/login?${new URLSearchParams({ ...extra, callbackUrl: callback }).toString()}`
}

/**
 * Where "Not you?" on the consent page goes: the login page, asking which Google
 * account to use, then the same request again for whoever signs in. Spelled from
 * the validated request, so it holds only what its authorize URL held; the
 * person, the nonce and the expiry of a ticket stay out, and GET
 * /oauth/authorize checks it all again.
 */
export function switchAccountPath(request: AuthorizationRequest): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    code_challenge_method: 'S256',
    scope: request.scopes.join(' '),
    resource: request.resource,
  })
  if (request.state !== null) query.set('state', request.state)
  return loginThenAuthorize(query, { [LOGIN_ACCOUNT_PARAM]: CHOOSE_ACCOUNT })
}

export async function handleAuthorize(url: URL, deps: AuthorizeDeps): Promise<Response> {
  const query = url.searchParams
  const proven = await provenClient(query, deps.resolveClient)
  if (proven === null) return errorPage(NOT_REGISTERED)
  const { client, redirectUri } = proven

  const state = validState(single(query, 'state'))
  const stateOk = !query.has('state') || state !== null
  const back = (error: AuthorizeErrorCode): Response =>
    seeOther(authorizationResponseUrl(redirectUri, { error }, state))

  const checked = checkParameters(query, client.id, stateOk)
  if (!checked.ok) return back(checked.error)

  const userId = await deps.sessionUserId()
  if (userId === null) return seeOther(loginThenAuthorize(query))

  const limit = await deps.rateLimit()
  if (limit === 'limited') return errorPage(TOO_MANY)
  if (limit === 'unavailable') return errorPage(UNAVAILABLE)

  const request: AuthorizationRequest = {
    clientId: client.id,
    redirectUri,
    codeChallenge: query.get('code_challenge')!,
    scopes: checked.scopes,
    resource: resourceOf(client.id),
    state,
  }
  const sealed = sealConsent(newConsentTicket(request, userId, deps.nowSeconds()), deps.consentKey)
  if (sealed.length > MAX_CONSENT_COOKIE_LENGTH) return back('invalid_request')
  return seeOther('/oauth/consent', consentCookieHeader(sealed))
}
