/**
 * The tokens while the app runs, and the only place that refreshes them.
 *
 * The server replaces both tokens at every refresh and has no grace window: a refresh token that
 * comes a second time, or two refreshes at once, end the sign-in. So there is one refresh at a
 * time, anyone who wants a new token waits until the phone tried to store it, and the old ones are
 * never used again. When the save fails, the new tokens are handed out from memory all the same,
 * and saved again after 5 s, for as long as that takes and the app runs.
 *
 * What no code here can mend: when the server replaced the tokens and its answer never arrived
 * (the 15 s limit, a lost connection, the app killed before the save), the phone still holds the
 * old refresh token and can't know. It keeps it, because the request may as well never have
 * arrived. The next refresh then either works, or the server takes it for a reuse, ends the
 * sign-in, and the person signs in again; saved check-ins stay on the phone.
 */
import { createQueue } from './queue'
import type { OAuthClient } from './oauth'
import type { TokenSet, TokenStore } from './token-store'

const REFRESH_BELOW_MS = 60_000
const SAVE_AGAIN_MS = 5_000

/** The tokens can't be had just now. The person is still signed in: read it as offline. */
export class TokensUnavailableError extends Error {
  constructor() {
    super('The sign-in cannot be used just now')
    this.name = 'TokensUnavailableError'
  }
}

/** The refresh token of a session that ended. */
export type LastToken =
  | { readonly kind: 'token'; readonly refreshToken: string }
  /** Nobody was signed in. */
  | { readonly kind: 'none' }
  /** The store could not be read, so there may have been one. */
  | { readonly kind: 'unreadable' }

export interface Ended {
  /** Resolves once a refresh that was under way is over: only then is it clear which is newest. */
  readonly newest: Promise<LastToken>
  /** Whether the store follows already. If not, it is tried again while the app runs. */
  readonly stored: Promise<boolean>
}

/** Names one stretch between two changes of who is signed in. Opaque: only `isCurrent` reads it. */
export type SessionMark = number

export interface Tokens {
  /** Reads the store, never the network. `unreadable`: ask again later, nobody is signed out. */
  restore(): Promise<'signed_in' | 'signed_out' | 'unreadable'>
  /** Null when signed out. Rejects with TokensUnavailableError. */
  getAccessToken(): Promise<string | null>
  /** After a 401: a newer token than the refused one, or null. Rejects like `getAccessToken`. */
  onUnauthorized(failedToken: string): Promise<string | null>
  /** Signs in with these tokens, replacing any before them. */
  adopt(tokens: TokenSet): Promise<Ended>
  /** Signs out on the phone. The caller revokes `newest`. */
  end(): Promise<Ended>
  /** Called when the server ended the sign-in, not after `end`. Answers how to stop listening. */
  onExpired(listener: () => void): () => void
  /** Taken before a request starts. A refresh, or reading the store at the start, keeps it. */
  mark(): SessionMark
  /** False once that sign-in ended or was replaced: an answer to it belongs to someone else. */
  isCurrent(mark: SessionMark): boolean
}

export interface TokensOptions {
  readonly store: TokenStore
  readonly oauth: Pick<OAuthClient, 'refresh'>
  readonly now?: () => number
}

/** One sign-in. It keeps its own newest tokens, even when it ended during a refresh. */
interface Session {
  tokens: TokenSet
  /** Every access token it had since the app started: tells its calls from an earlier person's. */
  readonly issued: Set<string>
  refreshing: Promise<string | null> | null
}

const newSession = (tokens: TokenSet): Session => ({
  tokens,
  issued: new Set([tokens.accessToken]),
  refreshing: null,
})

export function createTokens({ store, oauth, now = Date.now }: TokensOptions): Tokens {
  /** Undefined until the store was read; from then on this counts and the store follows. */
  let current: Session | null | undefined
  let changes = 0
  let reading: ReturnType<TokenStore['read']> | null = null
  let saveAgain: ReturnType<typeof setTimeout> | undefined
  const inTurn = createQueue()
  const listeners = new Set<() => void>()

  const isCurrent = (session: Session): boolean => current === session

  function change(next: Session | null): void {
    current = next
    changes += 1
  }

  /** Makes the store say what `current` says when its turn comes. Never rejects. */
  function persist(): Promise<boolean> {
    return inTurn(async () => {
      clearTimeout(saveAgain)
      const done = await (current ? store.save(current.tokens) : store.clear())
      if (!done) saveAgain = setTimeout(() => void persist(), SAVE_AGAIN_MS)
      return done
    })
  }

  /**
   * Has the store read once. It answers no session on purpose: whoever waited must look at
   * `current` afterwards, because a sign-out may have run in between.
   */
  async function load(): Promise<void> {
    if (current !== undefined) return
    reading ??= store.read()
    const read = await reading
    reading = null
    // Someone may have signed in or out while the store was read: when a read failed, the one who
    // asked may start another just before a sign-out that waited for the first goes on.
    if (current === undefined) {
      if (read.kind === 'unreadable') throw new TokensUnavailableError()
      current = read.kind === 'tokens' ? newSession(read.tokens) : null
    }
  }

  async function renew(session: Session): Promise<string | null> {
    const result = await oauth.refresh(session.tokens.refreshToken)
    if (result.ok) {
      session.tokens = result.tokens
      session.issued.add(result.tokens.accessToken)
      if (isCurrent(session)) await persist()
      return isCurrent(session) ? session.tokens.accessToken : null
    }
    if (result.error.kind !== 'invalid_grant') throw new TokensUnavailableError()
    if (isCurrent(session)) {
      change(null)
      const wiped = persist()
      for (const listener of listeners) {
        try {
          listener()
        } catch {
          // The sign-in is over either way: the other listeners and the caller must hear of it.
        }
      }
      await wiped
    }
    return null
  }

  function refreshOnce(session: Session): Promise<string | null> {
    session.refreshing ??= renew(session).finally(() => {
      session.refreshing = null
    })
    return session.refreshing
  }

  async function getAccessToken(): Promise<string | null> {
    await load()
    const session = current
    if (!session) return null
    const fresh = session.tokens.expiresAt - now() >= REFRESH_BELOW_MS
    return fresh && session.refreshing === null ? session.tokens.accessToken : refreshOnce(session)
  }

  async function replaceWith(next: Session | null): Promise<Ended> {
    // Without a pause once the store was read: who looked at a mark just before can rely on it.
    if (current === undefined) await load().catch(() => undefined)
    const last = current
    change(next)
    const stored = persist()
    if (!last) {
      return { newest: Promise.resolve({ kind: last === null ? 'none' : 'unreadable' }), stored }
    }
    const newest = Promise.resolve(last.refreshing)
      .catch(() => null)
      .then((): LastToken => ({ kind: 'token', refreshToken: last.tokens.refreshToken }))
    return { newest, stored }
  }

  return {
    async restore() {
      try {
        await load()
        return current ? 'signed_in' : 'signed_out'
      } catch {
        return 'unreadable'
      }
    },
    getAccessToken,
    async onUnauthorized(failedToken) {
      await load()
      const session = current
      // A call from before another person signed in must not go out again under their name.
      if (!session?.issued.has(failedToken)) return null
      return session.tokens.accessToken === failedToken ? refreshOnce(session) : getAccessToken()
    },
    adopt: (tokens) => replaceWith(newSession(tokens)),
    end: () => replaceWith(null),
    onExpired(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    mark: () => changes,
    isCurrent: (mark) => mark === changes,
  }
}
