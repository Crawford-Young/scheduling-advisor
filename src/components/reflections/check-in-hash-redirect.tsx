'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'

const OLD_CHECK_IN_HASH = '#day-check-in'

/**
 * The day check-in moved from /reflections to /check-in (#804). A hash never
 * reaches the server, so old `/reflections#day-check-in` bookmarks are sent on
 * from the browser. Renders nothing.
 */
export function CheckInHashRedirect(): null {
  const router = useRouter()
  React.useEffect(() => {
    if (window.location.hash === OLD_CHECK_IN_HASH) router.replace('/check-in')
  }, [router])
  return null
}
