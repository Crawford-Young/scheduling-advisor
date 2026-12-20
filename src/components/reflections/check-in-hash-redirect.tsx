'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'

const OLD_CHECK_IN_HASH = '#day-check-in'

/**
 * The day check-in moved from /reflections to /check-in (#804). A hash never
 * reaches the server, so old `/reflections#day-check-in` bookmarks are sent on
 * from the browser, on load and when the hash changes later. Renders nothing.
 */
export function CheckInHashRedirect(): null {
  const router = useRouter()
  React.useEffect(() => {
    const redirectOldHash = (): void => {
      if (window.location.hash === OLD_CHECK_IN_HASH) router.replace('/check-in')
    }
    redirectOldHash()
    window.addEventListener('hashchange', redirectOldHash)
    return () => window.removeEventListener('hashchange', redirectOldHash)
  }, [router])
  return null
}
