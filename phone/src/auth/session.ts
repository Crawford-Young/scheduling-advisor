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
  type Callback,
  REDIRECT_URI,
  REVOKE_LIMIT_MS,
  type OAuthClient,
  type OAuthFailure,
} from './oauth'
import type { Ended, SessionMark, Tokens } from './tokens'

export type { SessionMark }

export type SignInResult =
  | { readonly kind: 'signed_in' }
  /**
   * Nothing to do or say: no sign-in is pending, the other path took this one, or the link answers
   * another one than the one that is pending, which can still finish.
   */
  | { readonly kind: 'ignored' }
  /**
   * The browser was closed (on Android the link may still arrive and finish the sign-in), or the
   * person signed out, or a newer sign-in finished, before this one did.
   */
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
  /**
   * Nothing changed: a hook said no, or this sign-in was over before they had all answered. It
   * ended by itself then, or a newer one took its place, which stays.
   */
  | { readonly kind: 'kept' }
  | {
      readonly kind: 'signed_out'
      /** False: the server could not be told, so its side runs out by itself. */
      readonly revoked: boolean
      /** False: tokens or a cache could not be removed from the phone yet. */
      readonly wiped: boolean
    }

export interface SignInNeeds {
  /**
   * Empties the live week cache and the query cache: another person may be signing in. Runs
   * before the new tokens are asked for and again once they are in place.
   */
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
  /**
   * Replaces the job that is waited for right before a sign-in or a sign-out changes the tokens:
   * it stops whatever still works for the person before. When it fails at a sign-in, nobody is
   * signed in afterwards. A sign-in that the server ends does not wait for it.
   */
  beforeChange(job: () => Promise<void>): void
  /**
   * For whoever keeps an answer: take a mark before the request, and right before each write ask
   * `isCurrent`. False means that the answer belongs to a session that is over.
   */
  mark: Tokens['mark']
  isCurrent: Tokens['isCurrent']
}

export interface AuthSessionOptions {
  readonly tokens: Tokens
  readonly attempts: Attempts
  readonly oauth: Pick<OAuthClient, 'exchangeCode' | 'revoke'>
  readonly openBrowser: OpenBrowser
  /** Android: any link to the app ends the wait for the browser, also one from another app. */
  readonly browserTakesAnyLink: boolean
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

/** The browser's answer to a sign-in, while it is checked. */
interface Answer {
  /** Which sign-in it answers, counted from the start of the app. 0: one from before. */
  readonly begun: number
  /** Someone signed out, or a newer sign-in finished: nobody may be signed in with it any more. */
  over: boolean
}

export function createSession(options: AuthSessionOptions): AuthSession {
  const { tokens, attempts, oauth, openBrowser, browserTakesAnyLink } = options
  let leave = (): Promise<void> => Promise.resolve()
  let signingIn: Promise<SignInResult> | null = null
  /** How many sign-ins were started since the app was. */
  let begun = 0
  /** Which of them each state belongs to. */
  const numbers = new Map<string, number>()
  /** Someone signed out: nobody may be signed in any more with this one or those before it. */
  let droppedUpTo = -1
  /** In the order they arrived. */
  const answers = new Set<Answer>()

  /** Ends a session on the server. False when it could not be told. */
  async function revoke({ newest }: Ended): Promise<boolean> {
    const last = await newest
    return last.kind === 'token' ? oauth.revoke(last.refreshToken) : last.kind === 'none'
  }

  /** For a sign-in that can't be kept: nobody is signed in afterwards. */
  async function undo(): Promise<void> {
    const ended = await tokens.end()
    void revoke(ended)
    await ended.stored
  }

  /** `foreign` is the result for the answer to another sign-in than the one that is pending. */
  async function complete(
    url: string,
    needs: SignInNeeds,
    foreign: 'ignored' | 'try_again',
  ): Promise<SignInResult> {
    const callback = parseCallback(url)
    const answer: Answer = { begun: numbers.get(callback?.state ?? '') ?? 0, over: false }
    answers.add(answer)
    try {
      return await check(answer, callback, needs, foreign)
    } finally {
      answers.delete(answer)
    }
  }

  async function check(
    answer: Answer,
    callback: Callback | null,
    { clearCaches }: SignInNeeds,
    foreign: 'ignored' | 'try_again',
  ): Promise<SignInResult> {
    // A function, because `over` changes while this waits.
    const isOver = (): boolean => answer.over
    const claim = await attempts.claim(callback?.state ?? null)
    if (isOver()) return { kind: 'cancelled' }
    if (claim.kind === 'none') return { kind: 'ignored' }
    if (claim.kind === 'unreadable') return { kind: 'storage' }
    if (claim.kind === 'other_state') return { kind: foreign }
    // The sign-out could not remove its attempt.
    if (answer.begun <= droppedUpTo) return { kind: 'ignored' }
    if (claim.kind !== 'claimed' || callback?.iss !== ISSUER) return { kind: 'try_again' }
    if (callback.error === 'access_denied') return { kind: 'refused' }
    if (callback.code === null) return { kind: 'try_again' }

    // Before the exchange, so that no token is left over when it fails.
    const emptied = await succeeds(clearCaches())
    if (isOver()) return { kind: 'cancelled' }
    if (!emptied) return { kind: 'storage' }
    const result = await oauth.exchangeCode({ code: callback.code, verifier: claim.verifier })
    if (isOver()) {
      if (result.ok) void oauth.revoke(result.tokens.refreshToken)
      return { kind: 'cancelled' }
    }
    if (!result.ok) return exchangeFailure(result.error)

    let before: SessionMark
    let left: boolean
    do {
      before = tokens.mark()
      left = await succeeds(leave())
      if (isOver()) {
        void oauth.revoke(result.tokens.refreshToken)
        return { kind: 'cancelled' }
      }
      // Again when an older sign-in landed meanwhile: that one has to be left now.
    } while (!tokens.isCurrent(before))

    // Older ones only: a newer one that is still under way replaces this one when it lands.
    for (const older of answers) {
      if (older === answer) break
      older.over = true
    }
    if (!left) {
      void oauth.revoke(result.tokens.refreshToken)
      await undo()
      return { kind: 'storage' }
    }
    const replaced = await tokens.adopt(result.tokens)
    void revoke(replaced)
    // Again, because the person before could still load something during the exchange.
    const [stored, emptiedAgain] = await Promise.all([replaced.stored, succeeds(clearCaches())])
    // Whoever ended this one meanwhile has also revoked its tokens.
    if (isOver()) return { kind: 'cancelled' }
    if (stored && emptiedAgain) return { kind: 'signed_in' }
    // Not stored: the replaced sign-in would be back after a restart. Not emptied: this person
    // would see what the one before left.
    await undo()
    return { kind: 'storage' }
  }

  async function signIn(needs: SignInNeeds): Promise<SignInResult> {
    let url: string
    const own = (begun += 1)
    try {
      const attempt = await attempts.begin()
      numbers.set(attempt.state, own)
      url = authorizeUrl(attempt)
    } catch {
      // The one before may still be stored, and a sign-out leaves it to this one to replace it.
      if (begun === own) await attempts.clear()
      return { kind: 'storage' }
    }
    try {
      const result = await openBrowser(url, REDIRECT_URI)
      // The attempt stays: on Android "closed" can be reported just before the link arrives.
      if (result.type !== 'success' || result.url === undefined) return { kind: 'cancelled' }
      return await complete(result.url, needs, browserTakesAnyLink ? 'ignored' : 'try_again')
    } catch {
      // A newer sign-in has replaced the attempt.
      if (begun === own) await attempts.clear()
      return { kind: 'no_browser' }
    }
  }

  async function allAgree(confirm: SignOutNeeds['confirm']): Promise<boolean> {
    for (const ask of confirm) {
      try {
        if (!(await ask())) return false
      } catch {
        return false
      }
    }
    return true
  }

  return {
    restore: () => tokens.restore(),
    signIn(needs) {
      if (signingIn !== null) return signingIn
      const call = signIn(needs).finally(() => {
        if (signingIn === call) signingIn = null
      })
      signingIn = call
      return call
    },
    completeFromLink: (url, needs) => complete(url, needs, 'ignored'),
    mark: () => tokens.mark(),
    isCurrent: (mark) => tokens.isCurrent(mark),
    beforeChange(job) {
      leave = job
    },
    async signOut({ confirm, clearCaches }) {
      const mark = tokens.mark()
      const begunBefore = begun
      if (!(await allAgree(confirm)) || !tokens.isCurrent(mark)) return { kind: 'kept' }
      // At once, and the attempt with it: nothing that began before the person asked for this may
      // still sign in, and a sign-in that began after it is not touched.
      droppedUpTo = begunBefore
      for (const answer of answers) {
        if (answer.begun <= begunBefore) answer.over = true
      }
      let dropped: Promise<void> | undefined
      // A newer sign-in has replaced the attempt and the call already.
      if (begun === begunBefore) {
        signingIn = null
        dropped = attempts.clear()
      }
      const left = await succeeds(leave())
      if (!tokens.isCurrent(mark)) return { kind: 'kept' }
      const ended = await tokens.end()
      // The phone is wiped while the server is told, not after: closing the app during those
      // seconds must not leave the tokens behind.
      const [revoked, stored, cleared] = await Promise.all([
        within(revoke(ended), REVOKE_LIMIT_MS),
        ended.stored,
        succeeds(clearCaches()),
        dropped,
      ])
      return { kind: 'signed_out', revoked, wiped: left && stored && cleared }
    },
  }
}
