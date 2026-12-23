import { proxySession } from '@/auth'
import {
  HTTP_UNAUTHORIZED,
  loginPath,
  PATHNAME_HEADER,
  SIGNED_OUT_ACTION_MESSAGE,
  verifyPath,
} from '@/lib/login-callback'
import { NextResponse, type NextRequest } from 'next/server'

/**
 * The header Next's client sends with every server-action call (`ACTION_HEADER`
 * in next/dist/client/components/app-router-headers). Next treats any POST
 * carrying it, an empty value included, as an action call.
 */
const ACTION_HEADER = 'next-action'

/** Whether Next would read this request as a server-action call. */
function isServerActionCall(req: NextRequest): boolean {
  return req.method === 'POST' && req.headers.has(ACTION_HEADER)
}

/** Lets the request on to its page or route, stamped with its own address. */
function passThrough(req: NextRequest): NextResponse {
  const headers = new Headers(req.headers)
  headers.set(PATHNAME_HEADER, `${req.nextUrl.pathname}${req.nextUrl.search}`)
  return NextResponse.next({ request: { headers } })
}

/** `root` itself or anything under it, never a sibling that only shares its letters. */
function isUnder(pathname: string, root: string): boolean {
  return pathname === root || pathname.startsWith(`${root}/`)
}

/** `/api` itself or anything under it: a caller that reads a status, not a page. */
function isApiPath(pathname: string): boolean {
  return isUnder(pathname, '/api')
}

/** Paths that answer a signed-out request themselves; no session is read for them. */
function isPublicHandlerPath(pathname: string): boolean {
  return (
    // The sign-in's own segment only: `/api/auth-extras` or `/api/authz` is another route (#466).
    isUnder(pathname, '/api/auth') ||
    // The matcher below no longer routes `/login` here, so this is a loop-breaker
    // rather than a live branch: it is what stops a logged-out visitor being
    // redirected from `/login` to `/login` if the matcher ever re-includes it.
    pathname === '/login' ||
    pathname === '/api/health' ||
    pathname === '/api/stripe/webhook'
  )
}

/** The answer to a refused request, in the shape its caller can read (see `proxy`). */
function refuse(req: NextRequest, pending: boolean): NextResponse {
  const { pathname, search } = req.nextUrl
  if (isApiPath(pathname)) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: HTTP_UNAUTHORIZED, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  if (isServerActionCall(req)) {
    return new NextResponse(SIGNED_OUT_ACTION_MESSAGE, {
      status: HTTP_UNAUTHORIZED,
      headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
    })
  }
  const toPage = pending ? verifyPath : loginPath
  return NextResponse.redirect(new URL(toPage(`${pathname}${search}`), req.url))
}

/**
 * The gate in front of every protected page and API route. A signed-out
 * request never reaches a page or a route handler and gets no data (#461):
 *
 * - an API request is answered 401 JSON, in the shape the route handlers' own
 *   401s use, and `no-store`. A redirect there handed `fetch` the login page's
 *   HTML with a 200, which no client could tell from an answer; the client
 *   sends the person to /login itself (`redirectToLogin`).
 * - a server-action call (a POST with Next's action header) is answered 401
 *   too, `no-store` (#485). A redirect there gave Next's client `{}` and a
 *   generic "unexpected response" error. The body is plain text, not JSON,
 *   because Next's client hands an exactly `text/plain` body of a 4xx to the
 *   caller as the error message and swallows any other: the action rejects
 *   with `SIGNED_OUT_ACTION_MESSAGE` and the caller shows the signed-out
 *   notice (`noticeSignedOut`). The header only picks this shape over the
 *   redirect for a request already refused; it lets nothing through.
 * - a page request is redirected to /login, carrying the address it asked for
 *   as `callbackUrl`. That address is the visitor's own, so `loginPath` drops
 *   one the login page would refuse, and the login page checks it again when
 *   it reads it (`loginCallbackTarget`).
 *
 * Someone with a second step still to pass is refused the same way, except
 * that a page sends them to /login/verify. `proxySession` gives no session for
 * them, so forgetting to ask would still refuse.
 *
 * Every branch refuses. Which one a request takes decides only the shape of
 * the refusal, so a path misread as a page is still refused.
 */
export default async function proxy(req: NextRequest): Promise<NextResponse> {
  if (isPublicHandlerPath(req.nextUrl.pathname)) return passThrough(req)
  const { session, pending, setCookies } = await proxySession(req)
  const response = session ? passThrough(req) : refuse(req, pending)
  // The one place a session's cookie is renewed; pages cannot set one.
  for (const cookie of setCookies) response.headers.append('Set-Cookie', cookie)
  return response
}

/**
 * An ALLOW-LIST of protected surfaces, not a negative-lookahead catch-all.
 *
 * The previous matcher — `/((?!_next/static|_next/image|favicon.ico|.*\.png$).*)`
 * — swallowed every path it did not explicitly exclude, so `/robots.txt`,
 * `/ads.txt`, and every unknown path redirected to `/login` and returned HTTP
 * 200. That made the host one infinite soft-404 surface with no reachable
 * `ads.txt`. Anything not listed here now falls through to Next, which means
 * public files are served and unknown paths return a real 404.
 *
 * The segments are the contents of `src/app/(app)/` plus `/upgrade` and the
 * OAuth consent page (cybond-specs#37); keep this
 * list and the `disallow` list in `src/app/robots.ts` describing the same set.
 * `/` is deliberately absent: it is the public home page, and `src/app/page.tsx`
 * itself sends a signed-in visitor on to `/calendar`.
 * Written as literals because Next statically analyses this object at build
 * time — it cannot be assembled from a variable.
 */
export const config = {
  matcher: [
    '/(calendar|chat|check-in|events|friends|goals|me|reflections|sessions|settings|templates|tokens|u|upgrade)(/.*)?',
    // The OAuth consent page. `/oauth/authorize` is deliberately absent: it
    // calls auth() itself, so a signed-out person reaches /login WITH a
    // callbackUrl back to the request (cybond-specs#37).
    '/oauth/consent',
    // Every API route except the public browser-error sink, which signed-out
    // visitors post to, the MCP route and the OAuth token, revoke and register
    // endpoints, whose machine clients have no session and must get an OAuth
    // answer, not the gate's 401, and the Vercel Cron routes, which check the
    // CRON_SECRET bearer themselves (#405). The three OAuth endpoints are
    // named exactly: any other route under `/api/oauth/` is gated (#347).
    // Excluded here rather than exempted in the handler, so
    // the proxy never runs for them. `/.well-known/*` and
    // `/oauth/authorize` are not listed above, so they stay out too.
    // `/api/auth/*` IS matched: the handler above lets it through, with
    // `/api/health` and the Stripe webhook. tests/unit/api-auth-gate.test.ts
    // walks every route file and holds the list of what a signed-out request
    // may reach, each with its reason.
    '/api/((?!client-errors$|mcp$|oauth/token$|oauth/revoke$|oauth/register$|cron/).*)',
  ],
}
