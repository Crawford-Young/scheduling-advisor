import { auth } from '@/auth'
import { NextResponse } from 'next/server'

export default auth((req) => {
  const isLoggedIn = !!req.auth
  const isAuthRoute = req.nextUrl.pathname.startsWith('/api/auth')
  // The matcher below no longer routes `/login` here, so this is a loop-breaker
  // rather than a live branch: it is what stops a logged-out visitor being
  // redirected from `/login` to `/login` if the matcher ever re-includes it.
  const isLoginPage = req.nextUrl.pathname === '/login'
  const isHealthCheck = req.nextUrl.pathname === '/api/health'
  const isStripeWebhook = req.nextUrl.pathname === '/api/stripe/webhook'
  if (isAuthRoute || isLoginPage || isHealthCheck || isStripeWebhook) return NextResponse.next()

  if (!isLoggedIn) {
    return NextResponse.redirect(new URL('/login', req.url))
  }

  return NextResponse.next()
})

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
    '/(calendar|chat|events|friends|goals|me|reflections|sessions|settings|tokens|u|upgrade)(/.*)?',
    // The OAuth consent page. `/oauth/authorize` is deliberately absent: it
    // calls auth() itself, so a signed-out person reaches /login WITH a
    // callbackUrl back to the request (cybond-specs#37).
    '/oauth/consent',
    // Every API route except the public browser-error sink, which signed-out
    // visitors post to, the MCP route and OAuth endpoints, whose machine
    // clients have no session and must get an OAuth answer, not a /login
    // redirect, and the Vercel Cron routes, which check the CRON_SECRET bearer
    // themselves (#405). Excluded here rather than exempted in the handler, so
    // Auth.js never does a session lookup for them. `/.well-known/*` and
    // `/oauth/authorize` are not listed above, so they stay out too.
    '/api/((?!client-errors$|mcp$|oauth/|cron/).*)',
  ],
}
