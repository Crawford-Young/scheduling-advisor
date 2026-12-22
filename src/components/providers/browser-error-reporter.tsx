'use client'
import { useEffect } from 'react'
import { noticeActionErrorEvent } from '@/lib/action-error-notice'
import { createClientErrorHandler, sendClientError } from '@/lib/client-error'

/**
 * Forwards uncaught browser errors and unhandled promise rejections to
 * `/api/client-errors`, which logs them through `reportError`, and gives an
 * uncaught action failure the person can act on (an older build after a
 * deploy, cybond-specs#49) the shared notice. Renders nothing.
 */
export function BrowserErrorReporter(): null {
  useEffect(() => {
    const report = createClientErrorHandler(sendClientError, () => window.location.pathname)
    const handle = (event: ErrorEvent | PromiseRejectionEvent): void => {
      report(event)
      noticeActionErrorEvent(event)
    }
    window.addEventListener('error', handle)
    window.addEventListener('unhandledrejection', handle)
    return () => {
      window.removeEventListener('error', handle)
      window.removeEventListener('unhandledrejection', handle)
    }
  }, [])
  return null
}
