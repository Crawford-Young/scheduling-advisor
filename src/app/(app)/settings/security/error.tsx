'use client'

import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import { RouteErrorFallback } from '@/lib/ui'

export default function SecurityError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}): React.JSX.Element {
  useReportBoundaryError(error)
  return <RouteErrorFallback error={error} reset={reset} title="Failed to load security settings" />
}
