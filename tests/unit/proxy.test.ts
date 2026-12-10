import { describe, it, expect, vi } from 'vitest'

// `src/proxy.ts` imports `@/auth`, whose next-auth chain resolves its own nested
// copy of `next/server` and fails under vitest. Only `config` is under test, so
// the auth wrapper is stubbed to a pass-through. The predecessor of this file
// dodged the problem by declaring its own regex literals inline and asserting
// against those — it imported nothing from the app and could not fail.
vi.mock('@/auth', () => ({ auth: (handler: unknown) => handler }))

import type { ProxyMatcher } from 'next/dist/build/analysis/get-page-static-info'

const { config } = await import('@/proxy')
const staticInfo = await import('next/dist/build/analysis/get-page-static-info')
const routeMatcherModule =
  await import('next/dist/shared/lib/router/utils/middleware-route-matcher')
// CJS modules: named exports surface on `default` under vitest's interop.
// Next's .d.ts does not declare `getMiddlewareMatchers`, though the JS exports it.
const { getMiddlewareMatchers } = (staticInfo.default ?? staticInfo) as unknown as {
  getMiddlewareMatchers(matchers: readonly string[], nextConfig: object): ProxyMatcher[]
}
const { getMiddlewareRouteMatcher } = (routeMatcherModule.default ??
  routeMatcherModule) as typeof routeMatcherModule

// The REAL matcher, compiled by Next's own build-time and request-time code, so
// the transport variants (.rsc, segment prefetch, _next/data) and any source
// Next would reject are covered. An invalid source fails this whole file at load
// (under vitest it surfaces as an AsyncLocalStorage invariant from Next's error
// reporter, not as the source error itself).
const routeMatcher = getMiddlewareRouteMatcher(getMiddlewareMatchers(config.matcher, {}))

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
  // route answer for themselves (a bearer client needs a 401 challenge, not a
  // redirect to /login); the authorize page calls auth() itself.
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/api/mcp',
  '/.well-known/oauth-authorization-server',
  '/oauth/authorize',
  '/api/oauth/token',
  '/api/oauth/revoke',
  '/api/oauth/register',
  '/api/mcp',
  // Vercel Cron (#405): the cron runner has no session; each route checks the
  // CRON_SECRET bearer itself, so a /login redirect would only break the job.
  '/api/cron/oauth-sweep',
  '/api/cron/cleanup-conversations',
]

const PROTECTED_PATHS = [
  '/events',
  '/events/anything',
  '/calendar',
  '/calendar/anything',
  '/chat/abc123',
  '/me',
  '/goals',
  '/goals/new',
  '/goals/7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  '/friends',
  '/friends/anything',
  '/reflections',
  '/sessions/7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  '/settings',
  '/tokens',
  '/u/someone',
  '/upgrade',
  '/api/calendar/events',
  // Admin-only feedback (cybond-specs#16): a signed-out visitor never reaches it.
  '/api/feedback',
  '/api/client-errors/extra',
  '/api/client-errors-not',
  // cybond-specs#37: the consent page needs a session; only the exact MCP
  // route and the /api/oauth/ endpoints escape.
  '/oauth/consent',
  // Only the exact MCP route and the oauth/ subtree are let through.
  '/api/mcp/extra',
  '/api/mcpx',
  '/api/oauth',
  '/api/oauthx/token',
  // Only the cron/ subtree is let through.
  '/api/cron',
  '/api/cronx/oauth-sweep',
]

function matches(pathname: string): boolean {
  return routeMatcher(pathname, {} as never, {})
}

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
