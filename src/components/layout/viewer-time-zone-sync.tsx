'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { readTimeZoneCookie, timeZoneCookie } from '@/lib/viewer-time-zone'

/** Set on <html> once the time zone is settled: no refresh was needed, or its refresh has committed. */
const TZ_SYNC_ATTRIBUTE = 'tzSync'
const TZ_SYNC_SETTLED = 'settled'

function markSettled(): void {
  document.documentElement.dataset[TZ_SYNC_ATTRIBUTE] = TZ_SYNC_SETTLED
}

/**
 * Tells the server the viewer's time zone (#85): writes the `tz` cookie from
 * the browser's own zone when it is missing or stale, then refreshes once so
 * this first render's server-side week maths re-runs in that zone. Renders
 * nothing. The cookie check makes it idempotent — a StrictMode re-run, or a
 * remount after the refresh, finds the cookie already set — and a browser
 * that refuses the cookie is never refreshed, so it cannot loop.
 *
 * It then sets `data-tz-sync="settled"` on <html>: at once when no refresh is
 * needed, otherwise once the refresh has COMMITTED. Next keeps a refresh's
 * transition pending until the new tree commits (its router comment on
 * `useTransition`'s `isPending`), and effects run after a commit, so the
 * attribute is the one signal the signed-in e2e specs wait on after a first
 * load (`tests/e2e/support/first-load.ts`). It changes nothing visible.
 */
export function ViewerTimeZoneSync(): null {
  const router = useRouter()
  const [isPending, startTransition] = React.useTransition()
  const refreshStarted = React.useRef(false)
  const sawPending = React.useRef(false)

  React.useEffect(() => {
    // A StrictMode re-run: the first run already started the refresh.
    if (refreshStarted.current) return
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (!zone || readTimeZoneCookie(document.cookie) === zone) {
      markSettled()
      return
    }
    document.cookie = timeZoneCookie(zone, window.location.protocol === 'https:')
    if (readTimeZoneCookie(document.cookie) !== zone) {
      markSettled()
      return
    }
    refreshStarted.current = true
    // A raw refresh from an effect throws under view transitions.
    startTransition(() => router.refresh())
  }, [router, startTransition])

  React.useEffect(() => {
    if (isPending) sawPending.current = true
    else if (sawPending.current) markSettled()
  }, [isPending])

  return null
}
