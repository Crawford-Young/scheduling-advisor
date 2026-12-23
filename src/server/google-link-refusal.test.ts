// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

// One Google account per person at sign-in (docs/agents/auth-and-google.md):
// when the adapter keeps a second Google account off a person, Auth.js answers
// with its own error redirect. The route wrapper sends the person to the page
// that says what happened instead, and keeps Auth.js's cookies. Which page is
// decided by the way in the app started, a sign-in or a calendar connect (the
// connect action's cookie), never by the scopes Google sends back.

import {
  GOOGLE_CONNECT_COOKIE,
  GOOGLE_REFUSAL_LANDING,
  OneGoogleAccountError,
  refuseGoogleLink,
  withGoogleRefusal,
} from '@/server/google-link-refusal'

const ORIGIN = 'https://cybond.example.test'
const AUTH_ERROR = `${ORIGIN}/api/auth/error?error=Configuration`
const FOUND = 302
const OK = 200
const STATE_CLEARED = 'authjs.state=; Max-Age=0; Path=/'
const PKCE_CLEARED = 'authjs.pkce.code_verifier=; Max-Age=0; Path=/'
const CONNECT_CLEARED = `${GOOGLE_CONNECT_COOKIE.name}=; Path=${GOOGLE_CONNECT_COOKIE.path}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`

/** Google's callback, carrying the connect action's cookie when the person came from a connect. */
function callback(connect = false): Request {
  const cookie = ['authjs.state=s', ...(connect ? [`${GOOGLE_CONNECT_COOKIE.name}=1`] : [])]
  return new Request(`${ORIGIN}/api/auth/callback/google?code=c&state=s`, {
    headers: { cookie: cookie.join('; ') },
  })
}

/** Auth.js's answer: a redirect that clears its own cookies on the way. */
function authRedirect(location: string): Response {
  const headers = new Headers({ location })
  headers.append('set-cookie', STATE_CLEARED)
  headers.append('set-cookie', PKCE_CLEARED)
  return new Response(null, { status: FOUND, headers })
}

/** A handler that refuses the link, as the adapter does, and answers with Auth.js's error. */
function refusing(seen: OneGoogleAccountError[] = []): () => Promise<Response> {
  return async () => {
    seen.push(refuseGoogleLink())
    return authRedirect(AUTH_ERROR)
  }
}

describe('withGoogleRefusal', () => {
  it('passes the handler’s own response through when nothing was refused', async () => {
    const response = authRedirect(`${ORIGIN}/calendar`)
    const handler = vi.fn(async () => response)

    const request = callback()
    expect(await withGoogleRefusal(handler)(request)).toBe(response)
    expect(handler).toHaveBeenCalledWith(request)
  })

  it('sends a refused sign-in to /login and keeps every cookie Auth.js set', async () => {
    const seen: OneGoogleAccountError[] = []

    const response = await withGoogleRefusal(refusing(seen))(callback())

    expect(seen.map((error) => error.refusal)).toEqual(['sign-in'])
    expect(response.status).toBe(FOUND)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/login`)
    expect(response.headers.getSetCookie()).toEqual([STATE_CLEARED, PKCE_CLEARED])
  })

  it('sends a refused calendar connect to the connect message and clears the connect cookie', async () => {
    const seen: OneGoogleAccountError[] = []

    const response = await withGoogleRefusal(refusing(seen))(callback(true))

    expect(seen.map((error) => error.refusal)).toEqual(['connect'])
    expect(response.headers.get('location')).toBe(`${ORIGIN}${GOOGLE_REFUSAL_LANDING.connect}`)
    expect(GOOGLE_REFUSAL_LANDING.connect).toBe('/login?google=connect')
    expect(response.headers.getSetCookie()).toEqual([STATE_CLEARED, PKCE_CLEARED, CONNECT_CLEARED])
  })

  it('clears the connect cookie on a connect that went through, keeping the answer', async () => {
    const handler = async (): Promise<Response> => authRedirect(`${ORIGIN}/settings`)

    const response = await withGoogleRefusal(handler)(callback(true))

    expect(response.status).toBe(FOUND)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/settings`)
    expect(response.headers.getSetCookie()).toEqual([STATE_CLEARED, PKCE_CLEARED, CONNECT_CLEARED])
  })

  it('reads only the connect cookie itself, not a cookie that merely ends with its name', async () => {
    const seen: OneGoogleAccountError[] = []
    const request = new Request(`${ORIGIN}/api/auth/callback/google`, {
      headers: { cookie: `x${GOOGLE_CONNECT_COOKIE.name}=1` },
    })

    await withGoogleRefusal(refusing(seen))(request)

    expect(seen.map((error) => error.refusal)).toEqual(['sign-in'])
  })

  it('redirects on the request’s origin when Auth.js sent no redirect', async () => {
    const handler = async (): Promise<Response> => {
      refuseGoogleLink()
      return new Response(null, { status: OK })
    }

    const response = await withGoogleRefusal(handler)(callback())

    expect(response.status).toBe(FOUND)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/login`)
  })

  it('keeps each request’s refusal to itself', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const seen: OneGoogleAccountError[] = []
    const refused = withGoogleRefusal(async () => {
      await held
      return refusing(seen)()
    })(callback(true))
    const plain = authRedirect(`${ORIGIN}/calendar`)
    const passing = withGoogleRefusal(async () => plain)(callback())

    expect(await passing).toBe(plain)
    release()
    expect((await refused).headers.get('location')).toBe(`${ORIGIN}/login?google=connect`)
    expect(seen.map((error) => error.refusal)).toEqual(['connect'])
  })
})

describe('refuseGoogleLink', () => {
  it('is a sign-in refusal outside any wrapped request', () => {
    const error = refuseGoogleLink()
    expect(error).toBeInstanceOf(OneGoogleAccountError)
    expect(error.refusal).toBe('sign-in')
  })
})

describe('GOOGLE_CONNECT_COOKIE', () => {
  it('goes only to Google’s callback, unread by scripts, for one sign-in’s length', () => {
    expect(GOOGLE_CONNECT_COOKIE).toMatchObject({
      value: '1',
      path: '/api/auth/callback/google',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
    })
    expect(GOOGLE_CONNECT_COOKIE.maxAge).toBeGreaterThan(0)
  })
})

describe('OneGoogleAccountError', () => {
  it('names which way in was refused', () => {
    const error = new OneGoogleAccountError('connect')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('OneGoogleAccountError')
    expect(error.refusal).toBe('connect')
  })
})
