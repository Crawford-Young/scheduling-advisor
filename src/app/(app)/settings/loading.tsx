import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// Mirrors the page: a title, then one flat group of 48px rows per section, in page
// order: Profile, Calendar, Day overrides, My templates, Integrations, Connected apps.
// (Import from Google Calendar joins only while connected, so it is left out.)
const SECTION_ROWS = [7, 6, 1, 1, 3, 1] as const

export default function SettingsLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-2xl">
        {/* The back link to Me (#804). */}
        <Skeleton className="mb-2 h-8 w-16 max-md:h-11" />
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
