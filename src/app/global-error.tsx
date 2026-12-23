'use client'

import '@/app/globals.css'
import { FONT_VARIABLES_CLASS } from '@/app/fonts'
import { useReportBoundaryError } from '@/hooks/use-report-boundary-error'
import { useResolvedTheme } from '@/hooks/use-resolved-theme'
import { RouteErrorFallback, Toaster } from '@/lib/ui'

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}): React.JSX.Element {
  useReportBoundaryError(error)
  // No ThemeProvider and no font classes out here: the root layout is gone.
  const theme = useResolvedTheme()
  return (
    <html
      lang="en"
      className={`${FONT_VARIABLES_CLASS} ${theme} antialiased`}
      style={{ colorScheme: theme }}
    >
      <body className="flex min-h-dvh items-center justify-center">
        <RouteErrorFallback error={error} reset={reset} />
        {/* It replaces the root layout and its Toaster, so the update notice needs its own. */}
        <Toaster />
      </body>
    </html>
  )
}
