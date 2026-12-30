/**
 * Signing in and out, without React: every call resolves to a result the screens turn into words,
 * and none rejects. The one secret-bearing value that enters is the redirect, which is read here
 * and not repeated.
 */
import type { Attempts } from './attempts'
import {
  authorizeUrl,
  ISSUER,
  parseCallback,
  REDIRECT_URI,
  REVOKE_LIMIT_MS,
  type OAuthClient,
  type OAuthFailure,
} from './oauth'
import type { Ended, Tokens } from './tokens'

export type SignInResult =
  | { readonly kind: 'signed_in' }
  /** Nothing to do or say: no sign-in is pending, or the other path took this one. */
  | { readonly kind: 'ignored' }
  /** The browser was closed. On Android the link may still arrive and finish the sign-in. */
  | { readonly kind: 'cancelled' }
  /** The person refused on the consent page. */
  | { readonly kind: 'refused' }
  | { readonly kind: 'offline' }
  /** The server can't answer just now. */
  | { readonly kind: 'busy'; readonly retryAfterSec?: number }
  /** The answer wasn't for this attempt, or came too late. A new attempt can work. */
  | { readonly kind: 'try_again' }
  /** The phone's secure storage, or the caches, can't be used just now. */
  | { readonly kind: 'storage' }
  | { readonly kind: 'no_browser' }

export type SignOutResult =
  /** A hook said no. Nothing changed. */
  | { readonly kind: 'kept' }
  | {
      readonly kind: 'signed_out'
      /** False: the server could not be told, so its side runs out by itself. */
      readonly revoked: boolean
      /** False: tokens or a cache could not be removed from the phone yet. */
      readonly wiped: boolean
    }

export interface SignInNeeds {
  /** Empties the live week cache and the query cache: another person may be signing in. */
  readonly clearCaches: () => Promise<void>
}

export interface SignOutNeeds extends SignInNeeds {
  /** Asked in order; one `false` (or a failure) keeps the person signed in. */
  readonly confirm: readonly (() => Promise<boolean>)[]
}

/** `openAuthSessionAsync`: the redirect comes in `url` when `type` is `success`. */
export type OpenBrowser = (
  url: string,
  redirectUri: string,
) => Promise<{ readonly type: string; readonly url?: string }>

export interface AuthSession {
  restore: Tokens['restore']
  /** A second call while the browser is open gets the result of the first. */
  signIn(needs: SignInNeeds): Promise<SignInResult>
  /** The redirect as Android hands it to the app: the whole address, unchanged. */
  completeFromLink(url: string, needs: SignInNeeds): Promise<SignInResult>
  signOut(needs: SignOutNeeds): Promise<SignOutResult>
}

export interface AuthSessionOptions {
  readonly tokens: Tokens
  readonly attempts: Attempts
  readonly oauth: Pick<OAuthClient, 'exchangeCode' | 'revoke'>
  readonly openBrowser: OpenBrowser
}

const succeeds = (call: Promise<unknown>): Promise<boolean> =>
  call.then(
    () => true,
    () => false,
  )

/** What `call` answers, or false after `limitMs`. */
async function within(call: Promise<boolean>, limitMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), limitMs)
  })
  try {
    return await Promise.race([call, limit])
  } finally {
    clearTimeout(timer)
  }
}

function exchangeFailure({ kind, retryAfterSec }: OAuthFailure): SignInResult {
  if (kind === 'offline') return { kind }
  if (kind === 'busy') return { kind, ...(retryAfterSec !== undefined && { retryAfterSec }) }
  return { kind: 'try_again' }
}

export function createSession(options: AuthSessionOptions): AuthSession {
  const { tokens, attempts, oauth, openBrowser } = options
  let signingIn: Promise<SignInResult> | null = null

  /** Ends a session on the server. False when it could not be told. */
  async function revoke({ newest }: Ended): Promise<boolean> {
    const last = await newest
    return last.kind === 'token' ? oauth.revoke(last.refreshToken) : last.kind === 'none'
  }

  async function complete(url: string, { clearCaches }: SignInNeeds): Promise<SignInResult> {
    const callback = parseCallback(url)
    const claim = await attempts.claim(callback?.state ?? null)
    if (claim.kind === 'none') return { kind: 'ignored' }
    if (claim.kind === 'unreadable') return { kind: 'storage' }
    if (claim.kind !== 'claimed' || callback?.iss !== ISSUER) return { kind: 'try_again' }
    if (callback.error === 'access_denied') return { kind: 'refused' }
    if (callback.code === null) return { kind: 'try_again' }

    // Before the exchange, so that no token is left over when it fails.
    if (!(await succeeds(clearCaches()))) return { kind: 'storage' }
    const result = await oauth.exchangeCode({ code: callback.code, verifier: claim.verifier })
    if (!result.ok) return exchangeFailure(result.error)
    const replaced = await tokens.adopt(result.tokens)
    void revoke(replaced)
    await replaced.stored
    return { kind: 'signed_in' }
  }

  async function signIn(needs: SignInNeeds): Promise<SignInResult> {
    let url: string
    try {
      url = authorizeUrl(await attempts.begin())
    } catch {
      return { kind: 'storage' }
    }
    try {
      const result = await openBrowser(url, REDIRECT_URI)
      // The attempt stays: on Android "closed" can be reported just before the link arrives.
      if (result.type !== 'success' || result.url === undefined) return { kind: 'cancelled' }
      return await complete(result.url, needs)
    } catch {
      await attempts.clear()
      return { kind: 'no_browser' }
    }
  }

  async function allAgree(confirm: SignOutNeeds['confirm']): Promise<boolean> {
    for (const ask of confirm) {
      if (!(await ask().catch(() => false))) return false
    }
    return true
  }

  return {
    restore: () => tokens.restore(),
    signIn(needs) {
      signingIn ??= signIn(needs).finally(() => {
        signingIn = null
      })
      return signingIn
    },
    completeFromLink: complete,
    async signOut({ confirm, clearCaches }) {
      if (!(await allAgree(confirm))) return { kind: 'kept' }
      const ended = await tokens.end()
      // The phone is wiped while the server is told, not after: closing the app during those
      // seconds must not leave the tokens behind.
      const [revoked, stored, cleared] = await Promise.all([
        within(revoke(ended), REVOKE_LIMIT_MS),
        ended.stored,
        succeeds(clearCaches()),
        attempts.clear(),
      ])
      return { kind: 'signed_out', revoked, wiped: stored && cleared }
    },
  }
}
