import { useEffect } from 'react'
import { reportBoundaryError, sendClientError } from '@/lib/client-error'

/**
 * Posts a render error caught by a route `error.tsx` or `global-error.tsx` to
 * `/api/client-errors`: React hands boundary-caught errors to the boundary, not
 * to `window`, so `BrowserErrorReporter` never sees them. Runs in an effect,
 * never during render; the shared dedupe in `@/lib/client-error` keeps a
 * StrictMode re-run or a re-render with the same error to one post.
 */
export function useReportBoundaryError(error: Error & { digest?: string }): void {
  useEffect(() => {
    reportBoundaryError(error, window.location.pathname, sendClientError)
  }, [error])
}
