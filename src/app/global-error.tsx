'use client'

import '@/app/globals.css'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import { RouteErrorFallback, Toaster } from '@/lib/ui'

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}): React.JSX.Element {
  useReportBoundaryError(error)
  return (
    <html lang="en" className="dark">
      <body className="flex min-h-dvh items-center justify-center">
        <RouteErrorFallback error={error} reset={reset} />
        {/* It replaces the root layout and its Toaster, so the update notice needs its own. */}
        <Toaster />
      </body>
    </html>
  )
}
