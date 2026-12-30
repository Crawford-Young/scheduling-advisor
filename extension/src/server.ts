import { z } from 'zod'
import type { BlockedSites } from '@/lib/site-blocking'
import {
  AUTHORIZE_URL,
  CLIENT_ID,
  ISSUER,
  LIST_URL,
  REQUEST_TIMEOUT_MS,
  RESOURCE,
  REVOKE_URL,
  SCOPE,
  TOKEN_URL,
} from './config'
import type { Problem } from './messages'
import { readBlockedSites, type Session } from './state'

// Every request the extension makes, all to Cybond. Tokens and codes travel in
// a header or a POST body, never in a URL. No cookie is sent, nothing is
// cached, and a redirect is refused rather than followed.

const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const HTTP_TOO_MANY = 429
const SECOND_MS = 1000
const RANDOM_BYTES = 32

/** How the token endpoint words a refresh refused for the plan alone; the token is not spent. */
export const PLAN_LAPSED = 'Cybond plan not active'

export type Tokens = Omit<Session, 'id'>

interface Failed {
  readonly kind: 'failed'
  readonly problem: Problem
}
interface Issued {
  readonly kind: 'issued'
  readonly tokens: Tokens
}
interface Read {
  readonly kind: 'read'
  readonly list: BlockedSites
}

/** One sign-in under way. The verifier and the state never leave the service worker's memory. */
export interface SignInRequest {
  readonly url: string
  readonly redirectUri: string
  readonly verifier: string
  readonly state: string
}

export interface Server {
  readList(accessToken: string): Promise<Read | Failed>
  refresh(refreshToken: string): Promise<Issued | Failed>
  /** The first pair for the address the sign-in window ended on; null when it brought no code. */
  exchange(request: SignInRequest, answer: string): Promise<Issued | Failed | null>
  /** Ends the sign-in at Cybond; false when Cybond did not confirm it. */
  revoke(refreshToken: string): Promise<boolean>
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  token_type: z.string().toLowerCase().pipe(z.literal('bearer')),
})
const errorSchema = z.object({ error: z.string(), error_description: z.string().optional() })

const failed = (problem: Problem): Failed => ({ kind: 'failed', problem })

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

function randomText(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(RANDOM_BYTES)))
}

export async function signInRequest(redirectUri: string): Promise<SignInRequest> {
  const verifier = randomText()
  const state = randomText()
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: SCOPE,
    resource: RESOURCE,
    state,
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
  })
  return { url: `${AUTHORIZE_URL}?${query.toString()}`, redirectUri, verifier, state }
}

/** The code in the redirect, or null unless it answers this very request and comes from Cybond. */
function codeIn(request: SignInRequest, answer: string): string | null {
  const query = new URL(answer).searchParams
  if (query.get('state') !== request.state || query.get('iss') !== ISSUER) return null
  return query.get('code')
}

export function createServer(send: typeof fetch, now: () => number): Server {
  /** The answer, or null when none came: no network, or none in time. */
  async function ask(url: string, init: RequestInit): Promise<Response | null> {
    try {
      return await send(url, {
        ...init,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch {
      return null
    }
  }

  function post(url: string, form: Readonly<Record<string, string>>): Promise<Response | null> {
    return ask(url, { method: 'POST', body: new URLSearchParams(form) })
  }

  async function bodyOf(response: Response): Promise<unknown> {
    try {
      return await response.json()
    } catch {
      return null
    }
  }

  async function tokenRequest(form: Readonly<Record<string, string>>): Promise<Issued | Failed> {
    const response = await post(TOKEN_URL, { ...form, client_id: CLIENT_ID, resource: RESOURCE })
    if (response === null) return failed('offline')
    if (response.status === HTTP_TOO_MANY) return failed('busy')
    if (response.status === HTTP_UNAUTHORIZED) return failed('signIn')
    const body = await bodyOf(response)
    if (response.status === HTTP_BAD_REQUEST) {
      const refusal = errorSchema.safeParse(body).data
      if (refusal?.error !== 'invalid_grant') return failed('server')
      return failed(refusal.error_description === PLAN_LAPSED ? 'plan' : 'signIn')
    }
    const read = tokenSchema.safeParse(body).data
    if (response.status !== HTTP_OK || read === undefined) return failed('server')
    return {
      kind: 'issued',
      tokens: {
        accessToken: read.access_token,
        refreshToken: read.refresh_token,
        expiresAt: now() + read.expires_in * SECOND_MS,
      },
    }
  }

  return {
    readList: async (accessToken) => {
      const response = await ask(LIST_URL, { headers: { authorization: `Bearer ${accessToken}` } })
      if (response === null) return failed('offline')
      if (response.status === HTTP_UNAUTHORIZED) return failed('signIn')
      if (response.status === HTTP_TOO_MANY) return failed('busy')
      const body = await bodyOf(response)
      if (response.status === HTTP_FORBIDDEN) {
        const plan = errorSchema.safeParse(body).data?.error === 'plan_inactive'
        return failed(plan ? 'plan' : 'server')
      }
      const list = response.status === HTTP_OK ? readBlockedSites(body) : null
      return list === null ? failed('server') : { kind: 'read', list }
    },
    refresh: (refreshToken) =>
      tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    exchange: async (request, answer) => {
      const code = codeIn(request, answer)
      if (code === null) return null
      return tokenRequest({
        grant_type: 'authorization_code',
        code,
        code_verifier: request.verifier,
        redirect_uri: request.redirectUri,
      })
    },
    revoke: async (refreshToken) => {
      const form = { token: refreshToken, token_type_hint: 'refresh_token', client_id: CLIENT_ID }
      return (await post(REVOKE_URL, form))?.status === HTTP_OK
    },
  }
}
