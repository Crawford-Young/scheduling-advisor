'use client'
import { useEffect } from 'react'
import { createClientErrorHandler, sendClientError } from '@/lib/client-error'

/**
 * Forwards uncaught browser errors and unhandled promise rejections to
 * `/api/client-errors`, which logs them through `reportError`. Renders nothing.
 */
export function BrowserErrorReporter(): null {
  useEffect(() => {
    const handle = createClientErrorHandler(sendClientError, () => window.location.pathname)
    window.addEventListener('error', handle)
    window.addEventListener('unhandledrejection', handle)
    return () => {
      window.removeEventListener('error', handle)
      window.removeEventListener('unhandledrejection', handle)
    }
  }, [])
  return null
}
