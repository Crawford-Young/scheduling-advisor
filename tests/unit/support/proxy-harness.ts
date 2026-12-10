import { NextRequest } from 'next/server'
import type { ProxyMatcher } from 'next/dist/build/analysis/get-page-static-info'

// Shared by the proxy tests (proxy.test.ts, api-auth-gate.test.ts): the REAL
// matcher compiled by Next's own code, and a way to call the proxy's handler
// as Auth.js would. Not a test file itself. Each test file stubs `@/auth` to a
// pass-through and imports `@/proxy` on its own (see proxy.test.ts for why),
// then hands the handler and `config.matcher` in here.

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

/**
 * Compiles `config.matcher` with Next's build-time and request-time code, so
 * the transport variants (.rsc, segment prefetch, _next/data) and any source
 * Next would reject are covered. An invalid source fails the importing file at
 * load (under vitest it surfaces as an AsyncLocalStorage invariant from Next's
 * error reporter, not as the source error itself).
 */
export function compileMatcher(matcher: readonly string[]): (pathname: string) => boolean {
  const routeMatcher = getMiddlewareRouteMatcher(getMiddlewareMatchers(matcher, {}))
  return (pathname) => routeMatcher(pathname, {} as never, {})
}

export const PROXY_TEST_ORIGIN = 'https://cybond.test'

const SIGNED_IN = { user: { id: 'user-1' }, expires: '2999-01-01T00:00:00.000Z' } as const

/** The request Auth.js hands the proxy: a NextRequest plus the session it read. */
export type ProxyRequest = NextRequest & { readonly auth: typeof SIGNED_IN | null }
/** `src/proxy.ts`'s default export once `@/auth` is stubbed to a pass-through. */
export type ProxyHandler = (request: ProxyRequest) => Response | Promise<Response>

interface ProxyRequestInit {
  readonly method?: string
  readonly signedIn?: boolean
}

export function proxyRequest(
  pathAndQuery: string,
  { method = 'GET', signedIn = false }: ProxyRequestInit = {},
): ProxyRequest {
  const request = new NextRequest(`${PROXY_TEST_ORIGIN}${pathAndQuery}`, { method })
  return Object.assign(request, { auth: signedIn ? SIGNED_IN : null })
}

/** True when the proxy let the request on to its page or route handler. */
export function passedThrough(response: Response): boolean {
  return response.headers.get('x-middleware-next') === '1'
}
