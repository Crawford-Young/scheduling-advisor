'use client'

import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import { RouteErrorFallback } from '@/lib/ui'

export default function FeedError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useReportBoundaryError(error)
  return <RouteErrorFallback error={error} reset={reset} title="Failed to load people search" />
}
