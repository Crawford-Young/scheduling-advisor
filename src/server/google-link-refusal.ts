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

/** Thrown by the adapter when a person already has another Google account. */
export class OneGoogleAccountError extends Error {
  override readonly name = 'OneGoogleAccountError'

  constructor(readonly refusal: GoogleRefusal) {
    super('A person has one Google account')
  }
}

interface RefusalNote {
  refusal?: GoogleRefusal
}

const notes = new AsyncLocalStorage<RefusalNote>()

/** A refusal always redirects, whatever Auth.js answered. */
const FOUND = 302

/** Marks the current Auth.js request as refused; a no-op outside one. */
export function noteGoogleRefusal(refusal: GoogleRefusal): void {
  const note = notes.getStore()
  if (note) note.refusal = refusal
}

/**
 * Wraps an Auth.js route handler: a refused link redirects to its landing on
 * the origin Auth.js redirected to, with every header (its cookies) kept.
 */
export function withGoogleRefusal<R extends Request>(
  handler: (request: R) => Promise<Response>,
): (request: R) => Promise<Response> {
  return async (request) => {
    const note: RefusalNote = {}
    const response = await notes.run(note, () => handler(request))
    if (!note.refusal) return response
    const headers = new Headers(response.headers)
    const base = response.headers.get('location') ?? request.url
    headers.set('location', new URL(GOOGLE_REFUSAL_LANDING[note.refusal], base).href)
    return new Response(null, { status: FOUND, headers })
  }
}
