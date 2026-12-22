'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'

// Old /reflections anchor to where its section lives now.
const MOVED_HASHES: ReadonlyMap<string, string> = new Map([
  ['#day-check-in', '/check-in'],
  ['#your-days', '/check-in#your-days'],
])

/**
 * The day check-in (#804) and Your days (cybond-specs#55) moved from
 * /reflections to /check-in. A hash never reaches the server, so old bookmarks
 * are sent on from the browser, on load and when the hash changes later.
 * Renders nothing.
 */
export function CheckInHashRedirect(): null {
  const router = useRouter()
  React.useEffect(() => {
    const redirectOldHash = (): void => {
      const target = MOVED_HASHES.get(window.location.hash)
      if (target !== undefined) router.replace(target)
    }
    redirectOldHash()
    window.addEventListener('hashchange', redirectOldHash)
    return () => window.removeEventListener('hashchange', redirectOldHash)
  }, [router])
  return null
}
