// Where `/login` sends a person after sign-in, and how a signed-out person is
// sent to `/login` (cybond-specs#37, design note §10; widened in #461). Pure,
// client-safe. `callbackUrl` is attacker-controlled, so it is honoured ONLY as
// a same-origin relative address of a page: a plain path that starts with ONE
// `/`, then an optional query. Anything else lands on the home page. Every
// rule below only refuses; none rewrites the value, so what is returned is
// exactly what was checked.
//
// The writers (the proxy, `redirectToLogin` and the OAuth authorize route)
// pass a URL-serialised address, so a real one is printable ASCII with no raw
// backslash and no fragment. The authorize route also re-writes its query with
// `URLSearchParams`, which percent-encodes every `/`, `:` and `\`, so its
// callbackUrl never holds `//` either.
import { isSameOriginPath } from '@/lib/same-origin-path'

export const DEFAULT_LOGIN_REDIRECT = '/'
export const LOGIN_PATH = '/login'
/** Typing the code that signs someone in, once /login has emailed it. */
export const SIGN_IN_CODE_PATH = `${LOGIN_PATH}/code`
/** The second step of signing in, and where a change that needs it again asks for it. */
export const VERIFY_PATH = `${LOGIN_PATH}/verify`
/** Setting a second step up again after a reset, before anything else opens. */
export const SET_UP_PATH = `${LOGIN_PATH}/setup`
/** Losing the second step: starting its reset, and coming back to finish it. */
export const RESET_PATH = `${LOGIN_PATH}/reset`
/** Cancelling a reset with the secret from its warning email. */
export const CANCEL_RESET_PATH = `${LOGIN_PATH}/cancel-reset`
/** What the proxy answers a signed-out API call with (`src/proxy.ts`). */
export const HTTP_UNAUTHORIZED = 401

/**
 * The request header that carries the address a page asked for, so the app
 * layout (which has no `searchParams`) can send a signed-out person to /login
 * to come back to it (#483). The proxy always overwrites it, so a client
 * cannot make the layout redirect somewhere it chose.
 */
export const PATHNAME_HEADER = 'x-pathname'

/**
 * The body the proxy answers a signed-out server action with, as `text/plain`
 * (#485). Next's client turns a non-RSC answer of 400 or more that is exactly
 * `text/plain` into an `Error` carrying the body, so this is the message the
 * action's promise rejects with. An action's own `auth()` guard throws the
 * same word, but only a dev build passes that message on: a production build
 * replaces it with a generic one, so there the proxy's 401 is what reaches us.
 */
export const SIGNED_OUT_ACTION_MESSAGE = 'Unauthorized'

/** Whether a server action failed because the session has ended (#485). */
export function isSignedOutActionError(error: unknown): boolean {
  return error instanceof Error && error.message === SIGNED_OUT_ACTION_MESSAGE
}

/** Far above a real authorize URL (redirect URI ≤ 2048, state ≤ 512), far below abuse. */
const MAX_CALLBACK_LENGTH = 4096
/**
 * Anything but printable ASCII (so whitespace, C0/C1 controls, DEL and every
 * raw non-ASCII character, which a serialised URL percent-encodes), a
 * backslash or a fragment.
 */
const UNSAFE = /[^\u0021-\u007e]|[\\#]/
/**
 * The root, or `/segment` one or more times, each segment unreserved
 * characters only. No `%`, so nothing encoded can hide a `/`, a backslash or
 * a dot segment from the checks below; no `:`, so no scheme; no empty segment,
 * so no `//` and no trailing slash. Every page path of this app fits (ids are
 * uuids, usernames are `[a-z0-9_]`).
 */
const PLAIN_PATH = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/
/** A segment the browser would resolve away, so the path is not the one checked. */
const DOT_SEGMENT = /^\.{1,2}$/
/**
 * A callback lands on a page: never on an API route (a GET nobody asked for,
 * the sign-in's own address included) and never back on the login page.
 */
const NON_PAGE_ROOTS = ['/api', LOGIN_PATH] as const

function isUnder(pathname: string, root: string): boolean {
  return pathname === root || pathname.startsWith(`${root}/`)
}

export function loginCallbackTarget(raw: string | readonly string[] | undefined): string {
  if (typeof raw !== 'string' || raw.length > MAX_CALLBACK_LENGTH) return DEFAULT_LOGIN_REDIRECT
  if (!isSameOriginPath(raw) || raw.includes('//') || UNSAFE.test(raw)) {
    return DEFAULT_LOGIN_REDIRECT
  }
  const queryStart = raw.indexOf('?')
  const pathname = queryStart === -1 ? raw : raw.slice(0, queryStart)
  if (!PLAIN_PATH.test(pathname)) return DEFAULT_LOGIN_REDIRECT
  if (pathname.split('/').some((segment) => DOT_SEGMENT.test(segment))) {
    return DEFAULT_LOGIN_REDIRECT
  }
  // Case-blind, so `/API/...` or `/Login` is refused too, whatever the router does with it.
  const folded = pathname.toLowerCase()
  if (NON_PAGE_ROOTS.some((root) => isUnder(folded, root))) return DEFAULT_LOGIN_REDIRECT
  return raw
}

/**
 * The login page's address, carrying `target` (a path with its query) back as
 * `callbackUrl` when the login page would honour it. A refused target, and the
 * home page (where sign-in lands anyway), give the bare `/login`. The login
 * page checks the value again when it reads it: this is tidiness, not the
 * defence.
 */
export function loginPath(target: string): string {
  return withCallback(LOGIN_PATH, target)
}

/** The second step's address, carrying `target` the way `loginPath` does. */
export function verifyPath(target: string): string {
  return withCallback(VERIFY_PATH, target)
}

/** The set-up page's address, carrying `target` the way `loginPath` does. */
export function setUpPath(target: string): string {
  return withCallback(SET_UP_PATH, target)
}

/** Marks an address as returned to from a confirmation (`ConfirmedNotice` reads and clears it). */
export const CONFIRMED_PARAM = 'confirmed'

/**
 * The second step's address for a change that needs it again. The way back is
 * marked, so the page can say that nothing has changed yet.
 */
export function confirmPath(target: string): string {
  const [pathname = '', query = ''] = target.split('?')
  const params = new URLSearchParams(query)
  params.set(CONFIRMED_PARAM, '1')
  return verifyPath(`${pathname}?${params.toString()}`)
}

/** `target` as it was before `confirmPath` marked it. */
export function withoutConfirmed(target: string): string {
  const [pathname = '', query = ''] = target.split('?')
  const params = new URLSearchParams(query)
  if (!params.has(CONFIRMED_PARAM)) return target
  params.delete(CONFIRMED_PARAM)
  return params.size === 0 ? pathname : `${pathname}?${params.toString()}`
}

function withCallback(page: string, target: string): string {
  if (loginCallbackTarget(target) === DEFAULT_LOGIN_REDIRECT) return page
  return `${page}?${new URLSearchParams({ callbackUrl: target }).toString()}`
}

/** The parts of `window.location` that `redirectToLogin` reads and calls. */
export interface LoginRedirectLocation {
  readonly pathname: string
  readonly search: string
  assign(url: string): void
}

/**
 * Browser only: sends a person whose session has ended (an API call answered
 * `HTTP_UNAUTHORIZED`) to `/login`, to come back to the page they are on.
 */
export function redirectToLogin(location: LoginRedirectLocation = window.location): void {
  location.assign(loginPath(`${location.pathname}${location.search}`))
}
