import path from 'path'
import type { NextConfig } from 'next'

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
      'upgrade-insecure-requests',
    ].join('; '),
  },
]

const nextConfig: NextConfig = {
  // No experimental.viewTransition: Next removed the flag in 16.3, and view
  // transitions work in the App Router without configuration.
  turbopack: {
    root: path.join(import.meta.dirname, '..'),
  },
  // Habits slice 2: /activities became /habits. Permanent, and Next passes the
  // query through, so an old `/activities?edit=<id>` link lands on the habit
  // edit deep link (an id that names no tracked series is ignored there).
  // next.config redirects run before the proxy, so /activities needs no
  // matcher entry. /feed (the People page) became /friends, whose Add friend
  // dialog holds the people search; same treatment.
  async redirects() {
    return [
      { source: '/activities', destination: '/habits', permanent: true },
      { source: '/feed', destination: '/friends', permanent: true },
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
