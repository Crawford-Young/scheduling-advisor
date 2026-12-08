import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// Mirrors the page: a title, then three flat sections of 48px rows.
const SECTION_ROWS = [5, 6, 1] as const

export default function SettingsLoading() {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-2xl">
        <Skeleton className="mb-6 h-8 w-32" />
        <div className="space-y-6">
          {SECTION_ROWS.map((rows, section) => (
            <div key={section}>
              <Skeleton className="mb-2 h-4 w-20" />
              <div className="space-y-2">
                {Array.from({ length: rows }).map((_, row) => (
                  <Skeleton key={row} className="h-10 w-full rounded-lg" />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </ViewTransition>
  )
}
