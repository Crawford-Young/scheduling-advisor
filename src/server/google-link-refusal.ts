import { AsyncLocalStorage } from 'node:async_hooks'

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
  'sign-in': '/login',
  connect: '/login?google=connect',
}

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

const CLEAR_CONNECT_COOKIE = `${GOOGLE_CONNECT_COOKIE.name}=; Path=${GOOGLE_CONNECT_COOKIE.path}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`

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

function cameFromConnect(request: Request): boolean {
  const cookies = (request.headers.get('cookie') ?? '').split(';')
  return cookies.some((cookie) => cookie.trim().startsWith(`${GOOGLE_CONNECT_COOKIE.name}=`))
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
 * Wraps an Auth.js route handler: a refused link redirects to its landing on
 * the origin Auth.js redirected to, with every header (its cookies) kept. The
 * connect cookie is cleared whenever it came along.
 */
export function withGoogleRefusal<R extends Request>(
  handler: (request: R) => Promise<Response>,
): (request: R) => Promise<Response> {
  return async (request) => {
    const connect = cameFromConnect(request)
    const note: RefusalNote = { way: connect ? 'connect' : 'sign-in', refused: false }
    const response = await notes.run(note, () => handler(request))
    if (!connect && !note.refused) return response
    const headers = new Headers(response.headers)
    if (connect) headers.append('set-cookie', CLEAR_CONNECT_COOKIE)
    if (!note.refused) {
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    }
    const base = response.headers.get('location') ?? request.url
    headers.set('location', new URL(GOOGLE_REFUSAL_LANDING[note.way], base).href)
    return new Response(null, { status: FOUND, headers })
  }
}
