// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

// One Google account per person at sign-in (docs/agents/auth-and-google.md):
// when the adapter keeps a second Google account off a person, Auth.js answers
// with its own error redirect. The route wrapper sends the person to the page
// that says what happened instead, and keeps Auth.js's cookies.

import {
  GOOGLE_REFUSAL_LANDING,
  OneGoogleAccountError,
  noteGoogleRefusal,
  withGoogleRefusal,
} from '@/server/google-link-refusal'

const ORIGIN = 'https://cybond.example.test'
const AUTH_ERROR = `${ORIGIN}/api/auth/error?error=Configuration`
const FOUND = 302
const OK = 200

function callback(): Request {
  return new Request(`${ORIGIN}/api/auth/callback/google?code=c&state=s`)
}

/** Auth.js's answer: a redirect that clears its own cookies on the way. */
function authRedirect(location: string): Response {
  const headers = new Headers({ location })
  headers.append('set-cookie', 'authjs.state=; Max-Age=0; Path=/')
  headers.append('set-cookie', 'authjs.pkce.code_verifier=; Max-Age=0; Path=/')
  return new Response(null, { status: FOUND, headers })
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
    const handler = async (): Promise<Response> => {
      noteGoogleRefusal('sign-in')
      return authRedirect(AUTH_ERROR)
    }

    const response = await withGoogleRefusal(handler)(callback())

    expect(response.status).toBe(FOUND)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/login`)
    expect(response.headers.getSetCookie()).toEqual([
      'authjs.state=; Max-Age=0; Path=/',
      'authjs.pkce.code_verifier=; Max-Age=0; Path=/',
    ])
  })

  it('sends a refused calendar connect to the connect message', async () => {
    const handler = async (): Promise<Response> => {
      noteGoogleRefusal('connect')
      return authRedirect(AUTH_ERROR)
    }

    const response = await withGoogleRefusal(handler)(callback())

    expect(response.headers.get('location')).toBe(`${ORIGIN}${GOOGLE_REFUSAL_LANDING.connect}`)
    expect(GOOGLE_REFUSAL_LANDING.connect).toBe('/login?google=connect')
  })

  it('redirects on the request’s origin when Auth.js sent no redirect', async () => {
    const handler = async (): Promise<Response> => {
      noteGoogleRefusal('sign-in')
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
    const refusing = withGoogleRefusal(async () => {
      await held
      noteGoogleRefusal('sign-in')
      return authRedirect(AUTH_ERROR)
    })(callback())
    const plain = authRedirect(`${ORIGIN}/calendar`)
    const passing = withGoogleRefusal(async () => plain)(callback())

    expect(await passing).toBe(plain)
    release()
    expect((await refusing).headers.get('location')).toBe(`${ORIGIN}/login`)
  })

  it('ignores a refusal noted outside any wrapped request', () => {
    expect(() => noteGoogleRefusal('sign-in')).not.toThrow()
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
