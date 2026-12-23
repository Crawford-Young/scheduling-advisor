import { beforeEach, describe, it, expect, vi } from 'vitest'

// `@/auth` opens the sign-in engine and its database pool, so it is replaced by
// one function: the session of a request the harness made. The predecessor of
// this file dodged the import by declaring its own regex literals inline and
// asserting against those: it imported nothing from the app and could not fail.
const mockProxySession = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ proxySession: mockProxySession }))

import {
  isSignedOutActionError,
  loginCallbackTarget,
  SIGNED_OUT_ACTION_MESSAGE,
} from '@/lib/login-callback'

import {
  compileMatcher,
  passedThrough,
  PROXY_TEST_ORIGIN,
  proxyRequest,
  proxySessionOf,
} from './support/proxy-harness'

const proxyModule = await import('@/proxy')
const { config, default: proxy } = proxyModule
beforeEach(() => mockProxySession.mockReset().mockImplementation(proxySessionOf))

// The REAL matcher, compiled by Next's own build-time and request-time code
// (see `compileMatcher`).
const matches = compileMatcher(config.matcher)

/**
 * Public paths must never reach the auth proxy. Before the AdSense compliance
 * wave the matcher was a negative-lookahead catch-all, so every path that was
 * not a static asset — `/robots.txt`, `/ads.txt`, and every unknown path —
 * was redirected to `/login` with HTTP 200. That is an infinite soft-404
 * surface, and AdSense cannot verify an `ads.txt` it can never fetch.
 */
const PUBLIC_PATHS = [
  '/',
  '/robots.txt',
  '/sitemap.xml',
  '/ads.txt',
  '/privacy',
  '/terms',
  '/login',
  '/login/code',
  '/definitely-not-a-real-page',
  // Public browser-error sink: signed-out visitors post to it.
  '/api/client-errors',
  // The installable app (cybond-specs#5): the browser fetches these without
  // cookies, so an auth redirect would make the app uninstallable.
  '/manifest.webmanifest',
  '/sw.js',
  '/icons/icon-192.png',
  '/icons/maskable-512.png',
  '/apple-icon.png',
  // The MCP authorization server (cybond-specs#37): machine clients with no
  // session. Discovery, the token, revoke and register endpoints, and the MCP
  // route answer for themselves (a bearer client needs a 401 challenge, not the
  // proxy's own 401, which carries none); the authorize page calls auth() itself.
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/api/mcp',
  '/.well-known/oauth-authorization-server',
  '/oauth/authorize',
  '/api/oauth/token',
  '/api/oauth/revoke',
  '/api/oauth/register',
  '/api/mcp',
  // Vercel Cron (#405): the cron runner has no session; each route checks the
  // CRON_SECRET bearer itself, so the proxy's 401 would only break the job.
  '/api/cron/oauth-sweep',
  '/api/cron/cleanup-conversations',
]

const PROTECTED_PATHS = [
  '/events',
  '/events/anything',
  '/calendar',
  '/calendar/anything',
  '/chat/abc123',
  // The daily check-in's own page (#804).
  '/check-in',
  '/me',
  '/goals',
  '/goals/new',
  '/goals/7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  '/friends',
  '/friends/anything',
  '/reflections',
  '/sessions/7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  '/settings',
  // The templates page (#828).
  '/templates',
  '/tokens',
  '/u/someone',
  '/upgrade',
  '/api/calendar/events',
  // Admin-only feedback (cybond-specs#16): a signed-out visitor never reaches it.
  '/api/feedback',
  '/api/client-errors/extra',
  '/api/client-errors-not',
  // cybond-specs#37: the consent page needs a session; only the exact MCP
  // route and the three /api/oauth/ endpoints escape.
  '/oauth/consent',
  // Only the exact MCP route and the exact token, revoke and register
  // endpoints are let through, never the rest of the oauth/ subtree (#347).
  '/api/mcp/extra',
  '/api/mcpx',
  '/api/oauth',
  '/api/oauth/',
  '/api/oauthx/token',
  '/api/oauth/authorize',
  '/api/oauth/new-endpoint',
  '/api/oauth/tokenx',
  '/api/oauth/token/extra',
  '/api/oauth/revoke/extra',
  '/api/oauth/register-x',
  // Only the cron/ subtree is let through.
  '/api/cron',
  '/api/cronx/oauth-sweep',
]

describe('proxy matcher', () => {
  it.each(PUBLIC_PATHS)('lets %s through without auth interception', (pathname) => {
    expect(matches(pathname)).toBe(false)
  })

  it.each(PROTECTED_PATHS)('still intercepts %s', (pathname) => {
    expect(matches(pathname)).toBe(true)
  })

  // /habits and /activities are permanent next.config redirects to /events,
  // which run before the proxy — the proxy then guards /events itself.
  it.each(['/habits', '/activities'])(
    'leaves the retired %s path to the next.config redirect',
    (pathname) => {
      expect(matches(pathname)).toBe(false)
    },
  )

  // /feed is a permanent next.config redirect to /friends, which runs before
  // the proxy — the proxy then guards /friends itself.
  it('leaves the retired /feed path to the next.config redirect', () => {
    expect(matches('/feed')).toBe(false)
  })

  it.each([
    '/events.rsc',
    '/events/anything.rsc',
    '/events.segments/_tree.segment.rsc',
    '/_next/data/build-id/events.json',
    '/api/calendar/events.rsc',
    '/oauth/consent.rsc',
  ])('still intercepts the transport variant %s', (pathname) => {
    expect(matches(pathname)).toBe(true)
  })

  it.each([
    '/privacy.rsc',
    '/privacy.segments/_tree.segment.rsc',
    '/_next/data/build-id/privacy.json',
  ])('lets the transport variant %s through', (pathname) => {
    expect(matches(pathname)).toBe(false)
  })

  it('never matches static asset paths', () => {
    expect(matches('/_next/static/chunk.js')).toBe(false)
    expect(matches('/favicon.ico')).toBe(false)
    expect(matches('/og.png')).toBe(false)
  })
})

// What the handler answers once the matcher has routed a request to it (#461).
// A signed-out request never reaches a page or a route handler: a page request
// is redirected to /login, an API request gets 401 JSON.
describe('proxy handler', () => {
  const GOAL_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'

  describe('a signed-out page request', () => {
    it.each([
      '/calendar',
      '/calendar?view=week&date=2026-12-10',
      `/goals/${GOAL_ID}/edit`,
      '/u/someone?as=friend',
      '/oauth/consent?client_id=dcr_abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=xyz',
    ])('is redirected to /login with %s as the callbackUrl', async (target) => {
      const response = await proxy(proxyRequest(target))
      expect(response.status).toBe(307)
      expect(passedThrough(response)).toBe(false)
      const location = new URL(response.headers.get('location') ?? '')
      expect(location.origin).toBe(PROXY_TEST_ORIGIN)
      expect(location.pathname).toBe('/login')
      expect([...location.searchParams.keys()]).toEqual(['callbackUrl'])
      // The value survives the trip and is one the login page honours.
      const callbackUrl = location.searchParams.get('callbackUrl') ?? undefined
      expect(callbackUrl).toBe(target)
      expect(loginCallbackTarget(callbackUrl)).toBe(target)
    })

    // The address is the visitor's own, so it is attacker-controlled: one the
    // login page would refuse is not carried at all.
    it.each([
      '/calendar?next=https://evil.example',
      '/calendar?next=//evil.example',
      '/calendar//evil.example',
      '/calendar/%5Cevil.example',
      '/u/%2F%2Fevil.example',
    ])('is redirected to the bare /login from %s', async (target) => {
      const response = await proxy(proxyRequest(target))
      expect(response.status).toBe(307)
      expect(passedThrough(response)).toBe(false)
      expect(response.headers.get('location')).toBe(`${PROXY_TEST_ORIGIN}/login`)
    })

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
      'is redirected, never passed on, when it is a %s',
      async (method) => {
        const response = await proxy(proxyRequest('/calendar', { method }))
        expect(response.status).toBe(307)
        expect(passedThrough(response)).toBe(false)
      },
    )
  })

  describe('a signed-out API request', () => {
    it.each([
      '/api/chat',
      '/api/calendar/events',
      '/api/feedback',
      '/api/stripe/checkout',
      '/api/stripe/portal',
      '/api/no-such-route',
      '/api/health/extra',
      '/api/stripe/webhook/extra',
      '/api',
    ])('gets 401 JSON from %s, not a redirect', async (pathname) => {
      const response = await proxy(proxyRequest(pathname, { method: 'POST' }))
      expect(response.status).toBe(401)
      expect(passedThrough(response)).toBe(false)
      expect(response.headers.get('location')).toBeNull()
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('content-type')).toContain('application/json')
      // The shape the route handlers' own 401s use.
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it('says nothing about the request in the 401', async () => {
      const response = await proxy(proxyRequest('/api/chat?conversation=abc123'))
      expect(await response.text()).toBe('{"error":"Unauthorized"}')
    })
  })

  // #485: a server action is a POST to the page's own address carrying Next's
  // `Next-Action` header. A redirect to /login there was followed by `fetch`
  // and answered `{}`, which Next's client threw as "An unexpected response".
  // The 401 is plain text because Next's client throws a 4xx `text/plain`
  // answer as an Error carrying the body, so the caller can tell signed out
  // from any other failure (`isSignedOutActionError`).
  describe('a signed-out server-action POST', () => {
    const ACTION_ID = '7f3a9c'

    function actionRequest(target: string, actionId = ACTION_ID) {
      const request = proxyRequest(target, { method: 'POST' })
      request.headers.set('next-action', actionId)
      return request
    }

    it.each([
      '/calendar',
      '/calendar?view=week&date=2026-12-10',
      `/goals/${GOAL_ID}/edit`,
      '/chat/abc123',
      '/oauth/consent?client_id=dcr_abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=xyz',
    ])('gets a plain-text 401 from %s, not a redirect', async (target) => {
      const response = await proxy(actionRequest(target))
      expect(response.status).toBe(401)
      expect(passedThrough(response)).toBe(false)
      expect(response.headers.get('location')).toBeNull()
      expect(response.headers.get('cache-control')).toBe('no-store')
      // Exactly `text/plain`: Next's client passes the body on only then.
      expect(response.headers.get('content-type')).toBe('text/plain')
      const body = await response.text()
      expect(body).toBe(SIGNED_OUT_ACTION_MESSAGE)
      expect(isSignedOutActionError(new Error(body))).toBe(true)
    })

    it('answers an action id of any value, an empty one included, as Next reads it', async () => {
      const response = await proxy(actionRequest('/calendar', ''))
      expect(response.status).toBe(401)
    })

    it('says nothing about the request in the 401', async () => {
      const response = await proxy(actionRequest('/u/someone?as=friend'))
      expect(await response.text()).toBe('Unauthorized')
    })

    // The header only picks the shape of a refusal: an action is always a POST,
    // so a GET carrying it is a page request and is redirected as one.
    it.each(['GET', 'HEAD'])(
      'still redirects a signed-out %s that carries the header',
      async (method) => {
        const request = proxyRequest('/calendar', { method })
        request.headers.set('next-action', ACTION_ID)
        const response = await proxy(request)
        expect(response.status).toBe(307)
        expect(passedThrough(response)).toBe(false)
      },
    )

    it('keeps the JSON 401 on an API path', async () => {
      const response = await proxy(actionRequest('/api/chat'))
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it.each(['/api/auth/session', '/api/health', '/api/stripe/webhook', '/login'])(
      'still lets a signed-out action-headed POST through to %s',
      async (pathname) => {
        expect(passedThrough(await proxy(actionRequest(pathname)))).toBe(true)
      },
    )

    it('lets a signed-in action through, stamped with its address', async () => {
      const request = proxyRequest('/calendar?view=week', { method: 'POST', signedIn: true })
      request.headers.set('next-action', ACTION_ID)
      const response = await proxy(request)
      expect(passedThrough(response)).toBe(true)
      expect(response.status).toBe(200)
      expect(response.headers.get('x-middleware-request-x-pathname')).toBe('/calendar?view=week')
    })
  })

  // Unchanged by #461: these are let through signed out, because each answers
  // for itself (tests/unit/api-auth-gate.test.ts holds the reasons).
  it.each([
    '/api/auth',
    '/api/auth/session',
    '/api/auth/signin/google',
    '/api/auth/callback/google',
    '/api/health',
    '/api/stripe/webhook',
    '/login',
  ])('still lets a signed-out request through to %s', async (pathname) => {
    expect(passedThrough(await proxy(proxyRequest(pathname)))).toBe(true)
  })

  // Only the sign-in's own segment passes (#466): a path that merely starts with
  // the same letters is another route, and a signed-out request to it is refused.
  it.each(['/api/auth-extras', '/api/auth-extras/abc', '/api/authz', '/api/authz/session'])(
    'refuses a signed-out request to the lookalike %s with the 401',
    async (pathname) => {
      const response = await proxy(proxyRequest(pathname))
      expect(passedThrough(response)).toBe(false)
      expect(response.status).toBe(401)
    },
  )

  it.each(['/calendar?view=week', '/oauth/consent', '/api/chat', '/api/calendar/events'])(
    'lets a signed-in request through to %s',
    async (target) => {
      const response = await proxy(proxyRequest(target, { signedIn: true }))
      expect(passedThrough(response)).toBe(true)
      expect(response.status).toBe(200)
    },
  )

  // Signed in with a second step still to pass (docs/agents/mfa.md): refused as
  // a signed-out request is, but a page goes to the second step.
  describe('a request before the second step', () => {
    it.each(['/calendar?view=week', '/settings', '/oauth/consent'])(
      'sends the page %s to the second step, to come back to it',
      async (target) => {
        const response = await proxy(proxyRequest(target, { signedIn: 'pending' }))
        expect(response.status).toBe(307)
        const location = new URL(response.headers.get('location')!)
        expect(location.pathname).toBe('/login/verify')
        expect(location.searchParams.get('callbackUrl')).toBe(target)
      },
    )

    it('gets 401 for an API route', async () => {
      const response = await proxy(proxyRequest('/api/chat', { signedIn: 'pending' }))
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it('gets 401 for a server action', async () => {
      const request = proxyRequest('/calendar', { method: 'POST', signedIn: 'pending' })
      request.headers.set('next-action', 'abc')
      const response = await proxy(request)
      expect(response.status).toBe(401)
      expect(await response.text()).toBe(SIGNED_OUT_ACTION_MESSAGE)
    })
  })

  // The proxy is the only place a session's cookie can be renewed or cleared.
  describe('the cookies the session read sets', () => {
    const COOKIES = ['cybond.session_token=a.b; Path=/; HttpOnly', 'other=1; Path=/']

    it.each([
      ['a request it lets on', '/calendar', true, 200],
      ['a redirected page', '/calendar', false, 307],
      ['a refused API request', '/api/chat', false, 401],
    ] as const)('go out with %s', async (_label, target, signedIn, status) => {
      mockProxySession.mockImplementation(async (request: Request) => ({
        ...(await proxySessionOf(request)),
        setCookies: COOKIES,
      }))
      const response = await proxy(proxyRequest(target, { signedIn }))
      expect(response.status).toBe(status)
      expect(response.headers.getSetCookie()).toEqual(COOKIES)
    })

    it.each(['/api/health', '/api/stripe/webhook', '/api/auth/callback/google', '/login'])(
      'are never asked for on the public path %s',
      async (pathname) => {
        await proxy(proxyRequest(pathname))
        expect(mockProxySession).not.toHaveBeenCalled()
      },
    )
  })

  describe('the request address handed on to the page (#483)', () => {
    // Next copies a header set through `NextResponse.next({ request })` onto the
    // request the page and layout read, as `x-middleware-request-<name>`.
    const FORWARDED = 'x-middleware-request-x-pathname'

    it('carries the pathname and query of a signed-in page request', async () => {
      const response = await proxy(
        proxyRequest('/calendar?view=week&date=2026-12-10', { signedIn: true }),
      )
      expect(response.headers.get(FORWARDED)).toBe('/calendar?view=week&date=2026-12-10')
    })

    it('replaces a client-supplied x-pathname with the real address', async () => {
      const request = proxyRequest('/goals', { signedIn: true })
      request.headers.set('x-pathname', '/me?spoofed=1')
      const response = await proxy(request)
      expect(response.headers.get(FORWARDED)).toBe('/goals')
    })

    it('forwards the address on the pass-through of a public handler path too', async () => {
      const request = proxyRequest('/api/health')
      request.headers.set('x-pathname', '/me')
      const response = await proxy(request)
      expect(response.headers.get(FORWARDED)).toBe('/api/health')
    })
  })
})
