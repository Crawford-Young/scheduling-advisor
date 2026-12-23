import { NextRequest } from 'next/server'
import type { ProxyMatcher } from 'next/dist/build/analysis/get-page-static-info'
import type { ProxyRead } from '@/auth'

// Shared by the proxy tests (proxy.test.ts, api-auth-gate.test.ts): the REAL
// matcher compiled by Next's own code, and requests whose session the stubbed
// `@/auth` can answer for. Not a test file itself. Each test file mocks
// `@/auth` with `proxySessionOf` and imports `@/proxy` on its own.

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

const SIGNED_IN = {
  user: {
    id: 'user-1',
    name: 'Maya',
    email: 'maya@example.test',
    emailVerified: true,
    image: null,
    plan: null,
  },
} as const

/** `'pending'`: signed in, with the second step still to pass. */
type SignedIn = boolean | 'pending'

const signedInRequests = new WeakMap<Request, SignedIn>()

/** What the engine would read for a request `proxyRequest` made; pass it to the `@/auth` mock. */
export async function proxySessionOf(request: Request): Promise<ProxyRead> {
  const signedIn = signedInRequests.get(request)
  return {
    session: signedIn === true ? SIGNED_IN : null,
    pending: signedIn === 'pending',
    setCookies: [],
  }
}

interface ProxyRequestInit {
  readonly method?: string
  readonly signedIn?: SignedIn
}

export function proxyRequest(
  pathAndQuery: string,
  { method = 'GET', signedIn = false }: ProxyRequestInit = {},
): NextRequest {
  const request = new NextRequest(`${PROXY_TEST_ORIGIN}${pathAndQuery}`, { method })
  signedInRequests.set(request, signedIn)
  return request
}

/** True when the proxy let the request on to its page or route handler. */
export function passedThrough(response: Response): boolean {
  return response.headers.get('x-middleware-next') === '1'
}
