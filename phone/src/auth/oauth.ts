/**
 * Cybond's token server, as this app uses it. The values are fixed here: the server's discovery
 * documents describe other clients. Everything secret travels in a form body, never in a URL, and
 * no result or error carries a token, a code or a verifier.
 */
import { z } from 'zod'

import { sendInTime, type Answer, type FetchLike } from '@/api/transport'
import { API_BASE_URL } from '@/config'

import type { TokenSet } from './token-store'

export const ISSUER = 'https://cybond.crawfordyoung.dev'
export const TOKEN_URL = `${ISSUER}/api/oauth/token`
export const REVOKE_URL = `${ISSUER}/api/oauth/revoke`
const AUTHORIZE_URL = `${ISSUER}/oauth/authorize`

export const CLIENT_ID = 'cybond-phone-app'
/** One slash: the server compares the whole text. */
export const REDIRECT_URI = 'dev.crawfordyoung.cybond:/oauth/callback'
const SCOPE = 'app:use'

const TIMEOUT_MS = 15_000
/** Signing out waits no longer than this for the server. */
export const REVOKE_LIMIT_MS = 5_000
const MS_PER_SECOND = 1_000
const OK = 200
const BAD_REQUEST = 400
const TOO_MANY_REQUESTS = 429
const SERVER_ERRORS = 500

export interface OAuthFailure {
  /**
   * `invalid_grant`: the server ended this sign-in or never knew it. `busy`: it can't answer just
   * now. `offline`: no whole answer came, so whether it did anything is unknown. `unexpected`:
   * anything else.
   */
  readonly kind: 'invalid_grant' | 'busy' | 'offline' | 'unexpected'
  readonly retryAfterSec?: number
}

export type GrantResult =
  | { readonly ok: true; readonly tokens: TokenSet }
  | { readonly ok: false; readonly error: OAuthFailure }

export interface OAuthClient {
  exchangeCode(input: { readonly code: string; readonly verifier: string }): Promise<GrantResult>
  /** Only tokens.ts calls this: a refresh token used twice ends the sign-in. */
  refresh(refreshToken: string): Promise<GrantResult>
  /** Whether the server ended the sign-in this token belongs to. */
  revoke(token: string): Promise<boolean>
}

export interface OAuthClientOptions {
  readonly fetch: FetchLike
  readonly now?: () => number
}

/** What the browser came back with. Null marks what was missing or empty. */
export interface Callback {
  readonly state: string | null
  readonly iss: string | null
  readonly code: string | null
  readonly error: string | null
}

const grantSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
})
const errorSchema = z.object({ error: z.string() })

function encode(parameters: Readonly<Record<string, string>>): string {
  return Object.entries(parameters)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&')
}

export function authorizeUrl(input: {
  readonly state: string
  readonly challenge: string
}): string {
  const query = encode({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    resource: API_BASE_URL,
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: 'S256',
  })
  return `${AUTHORIZE_URL}?${query}`
}

const decode = (text: string): string => decodeURIComponent(text.replaceAll('+', ' '))

/**
 * Reads the redirect. Null when it isn't our address, can't be read, names a parameter twice, or
 * brings a code and an error at once.
 * The caller checks `state` and `iss` before it uses the rest.
 */
export function parseCallback(url: string): Callback | null {
  const [address, query = ''] = url.replace(/#.*$/s, '').split(/\?(.*)/s)
  if (address !== REDIRECT_URI) return null
  const values = new Map<string, string>()
  try {
    for (const pair of query.split('&').filter((part) => part !== '')) {
      const cut = pair.includes('=') ? pair.indexOf('=') : pair.length
      const name = decode(pair.slice(0, cut))
      if (values.has(name)) return null
      values.set(name, decode(pair.slice(cut + 1)))
    }
  } catch {
    return null
  }
  const valueOf = (name: string): string | null => values.get(name) || null
  const code = valueOf('code')
  const error = valueOf('error')
  if (code !== null && error !== null) return null
  return { state: valueOf('state'), iss: valueOf('iss'), code, error }
}

function failureOf({ status, retryAfterSec, body }: Answer): OAuthFailure {
  if (status === TOO_MANY_REQUESTS || status >= SERVER_ERRORS) {
    return { kind: 'busy', ...(retryAfterSec !== undefined && { retryAfterSec }) }
  }
  const ended =
    status === BAD_REQUEST && errorSchema.safeParse(body).data?.error === 'invalid_grant'
  return { kind: ended ? 'invalid_grant' : 'unexpected' }
}

export function createOAuthClient({ fetch, now = Date.now }: OAuthClientOptions): OAuthClient {
  const post = (
    url: string,
    parameters: Readonly<Record<string, string>>,
    timeoutMs: number,
  ): Promise<Answer> =>
    sendInTime(
      fetch,
      url,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: encode(parameters),
      },
      timeoutMs,
    )

  async function grant(parameters: Readonly<Record<string, string>>): Promise<GrantResult> {
    // Counted from before the request, so the token never looks younger than it is.
    const askedAt = now()
    let answer: Answer
    try {
      answer = await post(TOKEN_URL, parameters, TIMEOUT_MS)
    } catch {
      return { ok: false, error: { kind: 'offline' } }
    }
    if (answer.status !== OK) return { ok: false, error: failureOf(answer) }
    const read = grantSchema.safeParse(answer.body)
    if (!read.success) return { ok: false, error: { kind: 'unexpected' } }
    const { access_token, refresh_token, expires_in } = read.data
    return {
      ok: true,
      tokens: {
        accessToken: access_token,
        refreshToken: refresh_token,
        expiresAt: askedAt + expires_in * MS_PER_SECOND,
      },
    }
  }

  return {
    exchangeCode: ({ code, verifier }) =>
      grant({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
      }),
    refresh: (refreshToken) =>
      grant({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: refreshToken }),
    async revoke(token) {
      try {
        const answer = await post(REVOKE_URL, { token, client_id: CLIENT_ID }, REVOKE_LIMIT_MS)
        return answer.status === OK
      } catch {
        return false
      }
    },
  }
}
