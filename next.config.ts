import { realpathSync } from 'node:fs'
import path from 'path'
import type { NextConfig } from 'next'
import { shouldUpgradeInsecureRequests } from './src/lib/csp-upgrade'

const securityHeaders = [
  { key: 'X-DNS-Prefetch-Control', value: 'on' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
  {
    key: 'Content-Security-Policy',
    // AdSense hosts (#129), from Google's published AdSense and consent-message
    // CSP guidance; not yet exercised against a live fill. One header serves
    // every route, but the loader only renders for free members
    // (src/components/ads/member-ad.tsx). frame-src and connect-src keep
    // 'self', the default-src they used to fall back to; ad images ride the
    // existing https: in img-src.
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-eval' 'unsafe-inline' https://pagead2.googlesyndication.com https://partner.googleadservices.com https://tpc.googlesyndication.com https://www.googletagservices.com https://fundingchoicesmessages.google.com https://*.adtrafficquality.google https://ep2.adtrafficquality.google",
      "frame-src 'self' https://googleads.g.doubleclick.net https://tpc.googlesyndication.com https://*.safeframe.googlesyndication.com https://www.google.com https://*.adtrafficquality.google",
      "connect-src 'self' https://pagead2.googlesyndication.com https://*.g.doubleclick.net https://fundingchoicesmessages.google.com https://*.adtrafficquality.google https://ep1.adtrafficquality.google https://adservice.google.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' blob: data: https:",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      ...(shouldUpgradeInsecureRequests(process.env.NEXT_PUBLIC_APP_URL)
        ? ['upgrade-insecure-requests']
        : []),
    ].join('; '),
  },
]

// Turbopack resolves only inside its root, so a checkout whose node_modules is
// a symlink to another checkout (a `.claude/worktrees/<name>` worktree, #623)
// needs the root widened to cover the link target. A normal install has a real
// node_modules directory (CI, Vercel, a plain clone), where this returns the
// original root unchanged, so production behaviour is the same.
function resolveTurbopackRoot(): string {
  const defaultRoot = path.join(import.meta.dirname, '..')
  try {
    const linkedRoot = path.dirname(realpathSync(path.join(import.meta.dirname, 'node_modules')))
    // Only widen to an ancestor of this checkout; any other layout keeps the default.
    return import.meta.dirname.startsWith(linkedRoot + path.sep) ? linkedRoot : defaultRoot
  } catch {
    return defaultRoot
  }
}

const nextConfig: NextConfig = {
  // `next build` checks the app's own files only: with the tests its type check passed Node's
  // 4 GB heap limit. `just typecheck` (the CI `static` job) checks every file.
  typescript: {
    tsconfigPath: process.env.NODE_ENV === 'production' ? 'tsconfig.build.json' : 'tsconfig.json',
  },
  // No experimental.viewTransition: Next removed the flag in 16.3, and view
  // transitions work in the App Router without configuration.
  turbopack: {
    root: resolveTurbopackRoot(),
  },
  // /activities became /habits (habits slice 2), and /habits became /events
  // (cybond-specs#30). Permanent, and Next passes the query through, so an old
  // `?edit=<id>` link lands on the series edit deep link (an id that names no
  // series of the viewer's is ignored there). next.config redirects run before
  // the proxy, so neither old path needs a matcher entry. /feed (the People page) became /friends, whose Add friend
  // dialog holds the people search; same treatment.
  async redirects() {
    return [
      { source: '/habits', destination: '/events', permanent: true },
      { source: '/activities', destination: '/events', permanent: true },
      { source: '/feed', destination: '/friends', permanent: true },
      // The /chat index is gone: Reflections is the one home for Cy (check-in,
      // conversations, New conversation). An exact-path match, so `/chat/<id>`
      // still opens; temporary, so no browser pins the old address.
      { source: '/chat', destination: '/reflections', permanent: false },
    ]
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: securityHeaders,
      },
    ]
  },
}

export default nextConfig
