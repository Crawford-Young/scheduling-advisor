'use client'

import '@/app/globals.css'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import { RouteErrorFallback } from '@/lib/ui'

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
      </body>
    </html>
  )
}
