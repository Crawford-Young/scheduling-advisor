// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// One Google account per person at sign-in (docs/agents/auth-and-google.md):
// when the adapter keeps a second Google account off a person, Auth.js answers
// with its own error redirect. The route wrapper sends the person to the page
// that says what happened instead, and keeps Auth.js's cookies. Which page is
// decided by the way in the app started, a sign-in or a calendar connect (the
// connect action's cookie), never by the scopes Google sends back.

// A throw has no response to carry the clear, so the wrapper clears the
// connect cookie through Next's cookie store, which Next sends with what it answers.
const mockCookieSet = vi.fn()
const mockCookies = vi.fn(async () => ({ set: mockCookieSet }))
vi.mock('next/headers', () => ({ cookies: () => mockCookies() }))

import {
  GOOGLE_CONNECT_COOKIE,
  GOOGLE_CONNECT_HOME,
  GOOGLE_REFUSAL_LANDING,
  OneGoogleAccountError,
  refuseGoogleLink,
  withGoogleRefusal,
} from '@/server/google-link-refusal'

const ORIGIN = 'https://cybond.example.test'
const OTHER_ORIGIN = 'https://auth.example.test'
/** The address the server is bound to, which Next reports as the request's off Vercel. */
const INTERNAL_ORIGIN = 'http://internal.example.test:8080'
const AUTH_ERROR = `${ORIGIN}/api/auth/error?error=Configuration`
const FOUND = 302
const OK = 200
const STATE_CLEARED = 'authjs.state=; Max-Age=0; Path=/'
const PKCE_CLEARED = 'authjs.pkce.code_verifier=; Max-Age=0; Path=/'
const CONNECT_CLEARED = `${GOOGLE_CONNECT_COOKIE.name}=; Path=${GOOGLE_CONNECT_COOKIE.path}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`

/** Auth.js's own redirect for an error it raised itself, to the sign-in page (`pages.signIn`). */
const SIGN_IN_ERROR = (type: string): string => `${ORIGIN}/login?error=${type}`

interface CallbackOptions {
  /** Google's own answer instead of a code, e.g. `access_denied` for a cancel. */
  readonly googleError?: string
  /** Auth.js's callback-url cookie: where the sign-in was to land. */
  readonly callbackUrl?: readonly [name: string, value: string]
  /** The origin the request reached the server on. */
  readonly origin?: string
}

/** Google's callback, carrying the connect action's cookie when the person came from a connect. */
function callback(
  connect = false,
  { googleError, callbackUrl, origin = ORIGIN }: CallbackOptions = {},
): Request {
  const cookie = [
    'authjs.state=s',
    ...(connect ? [`${GOOGLE_CONNECT_COOKIE.name}=1`] : []),
    ...(callbackUrl ? [`${callbackUrl[0]}=${callbackUrl[1]}`] : []),
  ]
  const query = googleError ? `error=${googleError}&state=s` : 'code=c&state=s'
  return new Request(`${origin}/api/auth/callback/google?${query}`, {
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
  beforeEach(() => {
    mockCookieSet.mockReset()
    mockCookies.mockClear()
    vi.stubEnv('AUTH_URL', undefined)
    vi.stubEnv('NEXTAUTH_URL', undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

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

  // Auth.js refuses a Google account that already belongs to another person
  // itself (OAuthAccountNotLinked), before the adapter runs; from a connect,
  // the sign-in page's "Sign out first" advice would sign in to that person.
  it('sends a connect that Auth.js refused itself to the connect message', async () => {
    const handler = async (): Promise<Response> =>
      authRedirect(SIGN_IN_ERROR('OAuthAccountNotLinked'))

    const response = await withGoogleRefusal(handler)(callback(true))

    expect(response.status).toBe(FOUND)
    expect(response.headers.get('location')).toBe(`${ORIGIN}${GOOGLE_REFUSAL_LANDING.connect}`)
    expect(response.headers.getSetCookie()).toEqual([STATE_CLEARED, PKCE_CLEARED, CONNECT_CLEARED])
  })

  it('sends a connect that failed at Google for any other reason to the connect message', async () => {
    const handler = async (): Promise<Response> => authRedirect(SIGN_IN_ERROR('OAuthCallbackError'))

    const response = await withGoogleRefusal(handler)(
      callback(true, { googleError: 'server_error' }),
    )

    expect(response.headers.get('location')).toBe(`${ORIGIN}${GOOGLE_REFUSAL_LANDING.connect}`)
    expect(response.headers.getSetCookie()).toEqual([STATE_CLEARED, PKCE_CLEARED, CONNECT_CLEARED])
  })

  // Cancel on Google's screen comes back as `error=access_denied`, which
  // Auth.js 0.41.3 turns into OAuthCallbackError: nothing was refused.
  it('sends a connect cancelled on Google’s screen straight back to Settings', async () => {
    const handler = async (): Promise<Response> => authRedirect(SIGN_IN_ERROR('OAuthCallbackError'))

    const response = await withGoogleRefusal(handler)(
      callback(true, { googleError: 'access_denied' }),
    )

    expect(GOOGLE_CONNECT_HOME).toBe('/settings')
    expect(response.status).toBe(FOUND)
    expect(response.headers.get('location')).toBe(`${ORIGIN}${GOOGLE_CONNECT_HOME}`)
    expect(response.headers.getSetCookie()).toEqual([STATE_CLEARED, PKCE_CLEARED, CONNECT_CLEARED])
  })

  it('leaves a sign-in’s own error redirect alone', async () => {
    const response = authRedirect(SIGN_IN_ERROR('OAuthAccountNotLinked'))

    expect(await withGoogleRefusal(async () => response)(callback())).toBe(response)
  })

  it('leaves a cancelled sign-in’s error redirect alone', async () => {
    const response = authRedirect(SIGN_IN_ERROR('OAuthCallbackError'))

    const request = callback(false, { googleError: 'access_denied' })
    expect(await withGoogleRefusal(async () => response)(request)).toBe(response)
  })

  it('keeps a connect’s redirect to a page that is not the sign-in page’s error', async () => {
    const handler = async (): Promise<Response> => authRedirect(`${ORIGIN}/login?next=1`)

    const response = await withGoogleRefusal(handler)(callback(true))

    expect(response.headers.get('location')).toBe(`${ORIGIN}/login?next=1`)
  })

  // Auth.js sends errors it can't show on the sign-in page to its own error
  // page; from a connect, that is no refusal and no Google answer either.
  it('passes a connect’s redirect to Auth.js’s error page through, clearing the connect cookie', async () => {
    const handler = async (): Promise<Response> => authRedirect(AUTH_ERROR)

    const response = await withGoogleRefusal(handler)(callback(true))

    expect(response.status).toBe(FOUND)
    expect(response.headers.get('location')).toBe(AUTH_ERROR)
    expect(response.headers.getSetCookie()).toEqual([STATE_CLEARED, PKCE_CLEARED, CONNECT_CLEARED])
  })

  it('passes a response whose Location does not parse through untouched', async () => {
    const response = new Response(null, { status: FOUND, headers: { location: 'http://[' } })

    expect(await withGoogleRefusal(async () => response)(callback())).toBe(response)
  })

  it('passes a connect whose Location does not parse through untouched, leaving its cookie to expire', async () => {
    const response = new Response(null, { status: FOUND, headers: { location: 'http://[' } })

    expect(await withGoogleRefusal(async () => response)(callback(true))).toBe(response)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(mockCookieSet).not.toHaveBeenCalled()
  })

  // Auth.js builds its own redirects on AUTH_URL's origin, else NEXTAUTH_URL's,
  // else the request's (next-auth `reqWithEnvURL`). Off Vercel the request's is
  // the address the server is bound to, so the landing takes Auth.js's base.
  it.each([
    ['a refused sign-in', false, {}, refusing(), '/login'],
    ['a refused connect', true, {}, refusing(), GOOGLE_REFUSAL_LANDING.connect],
    [
      'a connect Auth.js refused itself',
      true,
      {},
      async (): Promise<Response> => authRedirect(SIGN_IN_ERROR('OAuthAccountNotLinked')),
      GOOGLE_REFUSAL_LANDING.connect,
    ],
    [
      'a connect cancelled on Google’s screen',
      true,
      { googleError: 'access_denied' },
      async (): Promise<Response> => authRedirect(SIGN_IN_ERROR('OAuthCallbackError')),
      GOOGLE_CONNECT_HOME,
    ],
  ] as const)(
    'lands %s on AUTH_URL’s origin, not the address the request was served on',
    async (_case, connect, options, handler, landing) => {
      vi.stubEnv('AUTH_URL', `${ORIGIN}/api/auth`)

      const response = await withGoogleRefusal(handler)(
        callback(connect, { ...options, origin: INTERNAL_ORIGIN }),
      )

      expect(response.status).toBe(FOUND)
      expect(response.headers.get('location')).toBe(`${ORIGIN}${landing}`)
    },
  )

  it('honours a callback-url cookie on AUTH_URL’s origin', async () => {
    vi.stubEnv('AUTH_URL', ORIGIN)
    const request = callback(false, {
      origin: INTERNAL_ORIGIN,
      callbackUrl: ['__Secure-authjs.callback-url', encodeURIComponent(`${ORIGIN}/events`)],
    })

    const response = await withGoogleRefusal(refusing())(request)

    expect(response.headers.get('location')).toBe(`${ORIGIN}/login?callbackUrl=%2Fevents`)
  })

  it('keeps only the origin of an AUTH_URL that has a path', async () => {
    vi.stubEnv('AUTH_URL', 'https://app.example.test/api/auth')
    const request = callback(false, {
      origin: INTERNAL_ORIGIN,
      callbackUrl: [
        '__Secure-authjs.callback-url',
        encodeURIComponent('https://app.example.test/events'),
      ],
    })

    const response = await withGoogleRefusal(refusing())(request)

    expect(response.headers.get('location')).toBe(
      'https://app.example.test/login?callbackUrl=%2Fevents',
    )
  })

  it('lands on an AUTH_URL that is plain http', async () => {
    vi.stubEnv('AUTH_URL', 'http://localhost:3000')

    const response = await withGoogleRefusal(refusing())(
      callback(false, { origin: INTERNAL_ORIGIN }),
    )

    expect(response.headers.get('location')).toBe('http://localhost:3000/login')
  })

  it('ignores a callback-url cookie on the served address when AUTH_URL names another origin', async () => {
    vi.stubEnv('AUTH_URL', ORIGIN)
    const request = callback(false, {
      origin: INTERNAL_ORIGIN,
      callbackUrl: ['authjs.callback-url', encodeURIComponent(`${INTERNAL_ORIGIN}/events`)],
    })

    const response = await withGoogleRefusal(refusing())(request)

    expect(response.headers.get('location')).toBe(`${ORIGIN}/login`)
  })

  it('takes NEXTAUTH_URL’s origin when AUTH_URL is unset', async () => {
    vi.stubEnv('NEXTAUTH_URL', ORIGIN)
    const request = callback(false, {
      origin: INTERNAL_ORIGIN,
      callbackUrl: ['__Secure-authjs.callback-url', encodeURIComponent(`${ORIGIN}/events`)],
    })

    const response = await withGoogleRefusal(refusing())(request)

    expect(response.headers.get('location')).toBe(`${ORIGIN}/login?callbackUrl=%2Fevents`)
  })

  it('takes AUTH_URL over NEXTAUTH_URL, as Auth.js does', async () => {
    vi.stubEnv('AUTH_URL', ORIGIN)
    vi.stubEnv('NEXTAUTH_URL', OTHER_ORIGIN)

    const response = await withGoogleRefusal(refusing())(
      callback(true, { origin: INTERNAL_ORIGIN }),
    )

    expect(response.headers.get('location')).toBe(`${ORIGIN}${GOOGLE_REFUSAL_LANDING.connect}`)
  })

  // With neither set Auth.js uses the request's origin, and so does the landing,
  // whatever origin Auth.js's answer named: local runs and e2e stay on their host.
  it.each([
    ['a refused sign-in', false, refusing(), '/login?callbackUrl=%2Fevents'],
    [
      'a connect Auth.js refused itself',
      true,
      async (): Promise<Response> =>
        authRedirect(`${OTHER_ORIGIN}/login?error=OAuthAccountNotLinked`),
      GOOGLE_REFUSAL_LANDING.connect,
    ],
  ] as const)(
    'lands %s on the request’s origin when neither AUTH_URL nor NEXTAUTH_URL is set',
    async (_case, connect, handler, landing) => {
      const request = callback(connect, {
        origin: INTERNAL_ORIGIN,
        callbackUrl: [
          '__Secure-authjs.callback-url',
          encodeURIComponent(`${INTERNAL_ORIGIN}/events`),
        ],
      })

      const response = await withGoogleRefusal(handler)(request)

      expect(response.headers.get('location')).toBe(`${INTERNAL_ORIGIN}${landing}`)
    },
  )

  // `authOrigin` deliberately falls back to the request's origin for any
  // non-http(s) or unparseable value, which is stricter than Auth.js (it takes
  // an ftp:// one); Google rejects such redirect URIs anyway. An empty AUTH_URL
  // is unset to Auth.js too, and NEXTAUTH_URL is not read behind it (`??`).
  it.each([
    ['not a url', undefined],
    ['mailto:team@example.test', undefined],
    ['ftp://files.example.test', undefined],
    ['', OTHER_ORIGIN],
  ])('lands on the request’s origin when AUTH_URL is %j', async (authUrl, nextAuthUrl) => {
    vi.stubEnv('AUTH_URL', authUrl)
    vi.stubEnv('NEXTAUTH_URL', nextAuthUrl)

    const response = await withGoogleRefusal(refusing())(
      callback(true, { origin: INTERNAL_ORIGIN }),
    )

    expect(response.headers.get('location')).toBe(
      `${INTERNAL_ORIGIN}${GOOGLE_REFUSAL_LANDING.connect}`,
    )
  })

  // Where the sign-in was to land is in Auth.js's callback-url cookie, an
  // absolute URL; it comes back as /login's callbackUrl only when that page
  // would honour it (`loginPath`), so the refusal is no open redirect: on
  // either base, every landing is a single-slash path on that base.
  describe.each([
    ['the request’s origin', undefined, ORIGIN],
    ['AUTH_URL’s origin', ORIGIN, INTERNAL_ORIGIN],
  ])('on %s', (_base, authUrl, served) => {
    it.each([
      ['__Secure-authjs.callback-url', `${ORIGIN}/events`, '/login?callbackUrl=%2Fevents'],
      [
        'authjs.callback-url',
        `${ORIGIN}/calendar?view=week`,
        '/login?callbackUrl=%2Fcalendar%3Fview%3Dweek',
      ],
      ['__Secure-authjs.callback-url', 'https://evil.example/events', '/login'],
      ['__Secure-authjs.callback-url', `${ORIGIN}//evil.example/events`, '/login'],
      ['__Secure-authjs.callback-url', `${ORIGIN}/api/auth/signout`, '/login'],
      ['__Secure-authjs.callback-url', `${ORIGIN}/`, '/login'],
      ['__Secure-authjs.callback-url', '%E0%A4%A', '/login'],
      ['x-authjs.callback-url', `${ORIGIN}/events`, '/login'],
    ])('sends a refused sign-in whose %s cookie is %s to %s', async (name, value, landing) => {
      vi.stubEnv('AUTH_URL', authUrl)
      const cookieValue = value.startsWith('%') ? value : encodeURIComponent(value)

      const response = await withGoogleRefusal(refusing())(
        callback(false, { origin: served, callbackUrl: [name, cookieValue] }),
      )

      expect(response.headers.get('location')).toBe(`${ORIGIN}${landing}`)
    })
  })

  // Over https Auth.js names its cookies `__Secure-` (@auth/core
  // `defaultCookies`), so that is the one it reads; the plain one is stale.
  it('takes the __Secure-authjs.callback-url cookie over authjs.callback-url, as Auth.js does over https', async () => {
    const request = new Request(`${ORIGIN}/api/auth/callback/google?code=c&state=s`, {
      headers: {
        cookie: [
          `authjs.callback-url=${encodeURIComponent(`${ORIGIN}/calendar`)}`,
          `__Secure-authjs.callback-url=${encodeURIComponent(`${ORIGIN}/events`)}`,
        ].join('; '),
      },
    })

    const response = await withGoogleRefusal(refusing())(request)

    expect(response.headers.get('location')).toBe(`${ORIGIN}/login?callbackUrl=%2Fevents`)
  })

  it('sends a refused sign-in that came with no cookies at all to the bare /login', async () => {
    const request = new Request(`${ORIGIN}/api/auth/callback/google?code=c&state=s`)

    const response = await withGoogleRefusal(refusing())(request)

    expect(response.headers.get('location')).toBe(`${ORIGIN}/login`)
  })

  it('sends a refused connect to the connect message whatever the callback-url cookie says', async () => {
    const response = await withGoogleRefusal(refusing())(
      callback(true, {
        callbackUrl: ['__Secure-authjs.callback-url', encodeURIComponent(`${ORIGIN}/events`)],
      }),
    )

    expect(response.headers.get('location')).toBe(`${ORIGIN}${GOOGLE_REFUSAL_LANDING.connect}`)
  })

  it('clears the connect cookie when the handler throws, and throws on', async () => {
    const failure = new Error('handler failed')
    const handler = async (): Promise<Response> => {
      throw failure
    }

    await expect(withGoogleRefusal(handler)(callback(true))).rejects.toBe(failure)
    expect(mockCookieSet).toHaveBeenCalledWith({ ...GOOGLE_CONNECT_COOKIE, value: '', maxAge: 0 })
  })

  it.each([
    [
      'the cookie store is out of reach',
      (): void => void mockCookies.mockRejectedValueOnce(new Error('no store')),
    ],
    [
      'the cookie store refuses the clear',
      (): void =>
        void mockCookieSet.mockImplementationOnce(() => {
          throw new Error('read-only store')
        }),
    ],
  ])('throws the handler’s own error when %s', async (_case, breakStore) => {
    const failure = new Error('handler failed')
    const handler = async (): Promise<Response> => {
      throw failure
    }
    breakStore()

    await expect(withGoogleRefusal(handler)(callback(true))).rejects.toBe(failure)
  })

  it('leaves the cookie store alone when a sign-in’s handler throws', async () => {
    const failure = new Error('handler failed')
    const handler = async (): Promise<Response> => {
      throw failure
    }

    await expect(withGoogleRefusal(handler)(callback())).rejects.toBe(failure)
    expect(mockCookieSet).not.toHaveBeenCalled()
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

  // The clear is written by hand from these fields: one it doesn't write (a
  // future `domain` or `partitioned`) would leave the set cookie in place.
  it('has every one of its attributes written into the clear', async () => {
    const response = await withGoogleRefusal(async () => authRedirect(`${ORIGIN}/settings`))(
      callback(true),
    )
    const clear = response.headers.getSetCookie().at(-1) ?? ''
    const written = clear
      .split('; ')
      .slice(1)
      .map((attribute) => attribute.replace(/=.*/, '').replaceAll('-', '').toLowerCase())
    const attributes = Object.entries<unknown>(GOOGLE_CONNECT_COOKIE)
      .filter(([field, value]) => field !== 'name' && field !== 'value' && value !== false)
      .map(([field]) => field.toLowerCase())

    expect(clear.startsWith(`${GOOGLE_CONNECT_COOKIE.name}=;`)).toBe(true)
    expect(written.toSorted()).toEqual(attributes.toSorted())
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
