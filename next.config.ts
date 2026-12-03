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
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-eval' 'unsafe-inline'",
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
  // matcher entry.
  async redirects() {
    return [{ source: '/activities', destination: '/habits', permanent: true }]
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
