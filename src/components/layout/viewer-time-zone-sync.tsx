'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { readTimeZoneCookie, timeZoneCookie } from '@/lib/viewer-time-zone'

/**
 * Tells the server the viewer's time zone (#85): writes the `tz` cookie from
 * the browser's own zone when it is missing or stale, then refreshes once so
 * this first render's server-side week maths re-runs in that zone. Renders
 * nothing. The cookie check makes it idempotent — a StrictMode re-run, or a
 * remount after the refresh, finds the cookie already set — and a browser
 * that refuses the cookie is never refreshed, so it cannot loop.
 */
export function ViewerTimeZoneSync(): null {
  const router = useRouter()

  React.useEffect(() => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (!zone || readTimeZoneCookie(document.cookie) === zone) return
    document.cookie = timeZoneCookie(zone, window.location.protocol === 'https:')
    if (readTimeZoneCookie(document.cookie) !== zone) return
    // A raw refresh from an effect throws under view transitions.
    React.startTransition(() => router.refresh())
  }, [router])

  return null
}
