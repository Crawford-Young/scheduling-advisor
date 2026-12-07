import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// Stand-in rows for the default (habits-only) list.
const ROW_KEYS = ['row-1', 'row-2', 'row-3', 'row-4'] as const

export default function EventsLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6" aria-busy="true">
        <div className="space-y-4">
          {/* Header row: h1, then the "All events" switch and New habit on the right. */}
          <div data-skeleton="header" className="flex min-h-11 items-center gap-4">
            <Skeleton className="mr-auto h-6 w-20" />
            <Skeleton className="h-5 w-28" />
            <Skeleton className="h-9 w-28" />
          </div>
          {/* The same 48px hairline-divided rows as HabitList. */}
          <div data-skeleton="list" className="divide-border divide-y">
            {ROW_KEYS.map((key) => (
              <div
                key={key}
                data-skeleton="row"
                className="flex min-h-12 items-center gap-3 px-2 py-1"
              >
                <Skeleton className="size-3 shrink-0 rounded-full" />
                <div className="min-w-0 flex-1 space-y-1">
                  <Skeleton className="h-4 w-40 max-w-full" />
                  <Skeleton className="h-3 w-56 max-w-full" />
                </div>
                <Skeleton className="h-6 w-14 shrink-0" />
                {/* Edit and delete: a 16px icon centred in each 44px button. */}
                <div className="flex shrink-0">
                  <Skeleton className="m-3.5 size-4" />
                  <Skeleton className="m-3.5 size-4" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </ViewTransition>
  )
}
