import { AsyncLocalStorage } from 'node:async_hooks'
import { cookies } from 'next/headers'

import { LOGIN_PATH, loginPath } from '@/lib/login-callback'

// One Google account per person at sign-in (docs/agents/auth-and-google.md).
// The adapter's `linkAccount` (src/server/auth-adapter.ts) keeps a second
// Google account off a person and throws; Auth.js turns any adapter throw into
// its generic error redirect. The Auth.js route runs inside
// `withGoogleRefusal`, so the adapter notes the refusal here and the person
// lands on the page that says what happened.

/** Which way in was refused: a sign-in from /login, or a calendar connect. */
export type GoogleRefusal = 'sign-in' | 'connect'

/** Where each refusal lands: /login shows the matching message (src/app/login/page.tsx). */
export const GOOGLE_REFUSAL_LANDING: Readonly<Record<GoogleRefusal, string>> = {
  'sign-in': LOGIN_PATH,
  connect: `${LOGIN_PATH}?google=connect`,
}

/** Where the calendar connect lives: a cancelled connect goes back there, as does Continue after a refused one. */
export const GOOGLE_CONNECT_HOME = '/settings'

/** Auth.js's own sign-in checks (state, PKCE) last 15 minutes; so does this. */
const CONNECT_COOKIE_SECONDS = 900

/**
 * Set by the calendar connect actions (src/server/actions/google-calendar.ts)
 * just before they send the person to Google, so the callback knows the way in
 * was a connect. The scopes Google sends back can't tell: the person may untick
 * the calendar one. Sent only to Google's callback, which clears it.
 */
export const GOOGLE_CONNECT_COOKIE = {
  name: 'cy.google-connect',
  value: '1',
  path: '/api/auth/callback/google',
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  maxAge: CONNECT_COOKIE_SECONDS,
} as const

/** The connect cookie with its value gone and its life over: every other attribute is the set one's. */
const CLEARED_CONNECT_COOKIE = { ...GOOGLE_CONNECT_COOKIE, value: '', maxAge: 0 } as const

const SAME_SITE_ATTRIBUTE = { lax: 'Lax', strict: 'Strict', none: 'None' } as const

/** `CLEARED_CONNECT_COOKIE` as a Set-Cookie header value. */
const CLEAR_CONNECT_HEADER = [
  `${CLEARED_CONNECT_COOKIE.name}=${CLEARED_CONNECT_COOKIE.value}`,
  `Path=${CLEARED_CONNECT_COOKIE.path}`,
  `Max-Age=${CLEARED_CONNECT_COOKIE.maxAge}`,
  CLEARED_CONNECT_COOKIE.httpOnly && 'HttpOnly',
  CLEARED_CONNECT_COOKIE.secure && 'Secure',
  `SameSite=${SAME_SITE_ATTRIBUTE[CLEARED_CONNECT_COOKIE.sameSite]}`,
]
  .filter(Boolean)
  .join('; ')

/**
 * Auth.js's callback-url cookie (@auth/core `defaultCookies`, `__Secure-`
 * prefixed over https): the absolute URL the sign-in was to land on.
 */
const AUTH_CALLBACK_URL_COOKIES = ['__Secure-authjs.callback-url', 'authjs.callback-url'] as const

/** What Google answers on its callback when the person cancels on its screen. */
const GOOGLE_CANCEL = 'access_denied'

/** Thrown by the adapter when a person already has another Google account. */
export class OneGoogleAccountError extends Error {
  override readonly name = 'OneGoogleAccountError'

  constructor(readonly refusal: GoogleRefusal) {
    super('A person has one Google account')
  }
}

interface RefusalNote {
  readonly way: GoogleRefusal
  refused: boolean
}

const notes = new AsyncLocalStorage<RefusalNote>()

/** A refusal always redirects, whatever Auth.js answered. */
const FOUND = 302

/** The schemes Auth.js can answer on. */
const WEB_PROTOCOLS: readonly string[] = ['http:', 'https:']

/**
 * The origin Auth.js builds its own redirects on (next-auth `reqWithEnvURL`):
 * `AUTH_URL`'s, else `NEXTAUTH_URL`'s, else the request's. Off Vercel the
 * request's is the address the server is bound to, so it comes last. A value
 * that is no http(s) URL falls back to the request's origin.
 */
function authOrigin(requestUrl: URL): string {
  const configured = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL
  if (!configured) return requestUrl.origin
  try {
    const url = new URL(configured)
    return WEB_PROTOCOLS.includes(url.protocol) ? url.origin : requestUrl.origin
  } catch {
    return requestUrl.origin
  }
}

/** The raw value of the request's cookie `name`, if it came along. */
function requestCookie(request: Request, name: string): string | undefined {
  const pairs = (request.headers.get('cookie') ?? '').split(';').map((pair) => pair.trim())
  const prefix = `${name}=`
  return pairs.find((pair) => pair.startsWith(prefix))?.slice(prefix.length)
}

/**
 * Where a refused sign-in was to land, as /login's address carrying it back:
 * only a page /login would honour (`loginPath`) on `origin`, Auth.js's own,
 * so this is no open redirect; anything else is the bare /login. Over https
 * Auth.js reads only the `__Secure-` cookie, so it comes first.
 */
function signInLanding(request: Request, origin: string): string {
  const raw = AUTH_CALLBACK_URL_COOKIES.map((name) => requestCookie(request, name)).find(Boolean)
  if (!raw) return LOGIN_PATH
  let target: URL
  try {
    target = new URL(decodeURIComponent(raw), origin)
  } catch {
    return LOGIN_PATH
  }
  if (target.origin !== origin) return LOGIN_PATH
  return loginPath(`${target.pathname}${target.search}`)
}

/** Whether Auth.js answered with its own error, which it sends to the sign-in page (`pages.signIn`). */
function isSignInError(location: URL): boolean {
  return location.pathname === LOGIN_PATH && location.searchParams.has('error')
}

/**
 * Marks the current Auth.js request as refused and answers the error to
 * throw, named for the way in the request started with. Outside a wrapped
 * request it is a sign-in refusal.
 */
export function refuseGoogleLink(): OneGoogleAccountError {
  const note = notes.getStore()
  if (note) note.refused = true
  return new OneGoogleAccountError(note?.way ?? 'sign-in')
}

/**
 * Where the person goes instead of Auth.js's answer, or none to keep it. A
 * refused link lands on its message, a sign-in's carrying where it was to
 * land. From a connect, Auth.js's own error (its OAuthAccountNotLinked for a
 * Google account that is another person's, or Google's) lands on the connect
 * message too, never the sign-in page's "Sign out first", which would sign in
 * to that other person; a cancel on Google's screen (Auth.js 0.41.3 answers
 * it as OAuthCallbackError) is no refusal and goes back to the connect.
 */
function landingFor(
  request: Request,
  location: URL,
  note: RefusalNote,
  origin: string,
): string | null {
  const connect = note.way === 'connect'
  if (note.refused) {
    return connect ? GOOGLE_REFUSAL_LANDING.connect : signInLanding(request, origin)
  }
  if (!connect || !isSignInError(location)) return null
  const cancelled = new URL(request.url).searchParams.get('error') === GOOGLE_CANCEL
  return cancelled ? GOOGLE_CONNECT_HOME : GOOGLE_REFUSAL_LANDING.connect
}

/** Where the response redirects, against the request's address; none when its Location doesn't parse. */
function responseLocation(response: Response, requestUrl: URL): URL | null {
  try {
    return new URL(response.headers.get('location') ?? requestUrl, requestUrl)
  } catch {
    return null
  }
}

/** Runs the handler with the request's note; a connect that throws still has its cookie cleared. */
async function run<R extends Request>(
  handler: (request: R) => Promise<Response>,
  request: R,
  note: RefusalNote,
): Promise<Response> {
  try {
    return await notes.run(note, () => handler(request))
  } catch (error) {
    // No response to carry the clear, so it goes through Next's cookie store.
    // Next 16 sends the store with a thrown redirect; its 500 for any other
    // error drops it, and the cookie's own 15 minutes are then the backstop.
    if (note.way === 'connect') {
      try {
        const store = await cookies()
        store.set(CLEARED_CONNECT_COOKIE)
      } catch {
        // A store that fails too must not hide the handler's own error.
      }
    }
    throw error
  }
}

/**
 * Wraps an Auth.js route handler: a refused link, and an error or cancel on
 * a connect, redirect to their landing (`landingFor`) on the origin Auth.js
 * itself answers on (`authOrigin`), with every header (its cookies) kept. The
 * connect cookie is cleared whenever it came along, a throw included; a
 * response whose Location doesn't parse goes through untouched.
 */
export function withGoogleRefusal<R extends Request>(
  handler: (request: R) => Promise<Response>,
): (request: R) => Promise<Response> {
  return async (request) => {
    const connect = requestCookie(request, GOOGLE_CONNECT_COOKIE.name) !== undefined
    const note: RefusalNote = { way: connect ? 'connect' : 'sign-in', refused: false }
    const response = await run(handler, request, note)
    const requestUrl = new URL(request.url)
    const location = responseLocation(response, requestUrl)
    if (!location) return response
    const origin = authOrigin(requestUrl)
    const landing = landingFor(request, location, note, origin)
    if (!connect && !landing) return response
    const headers = new Headers(response.headers)
    if (connect) headers.append('set-cookie', CLEAR_CONNECT_HEADER)
    if (!landing) {
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    }
    headers.set('location', new URL(landing, origin).href)
    return new Response(null, { status: FOUND, headers })
  }
}
