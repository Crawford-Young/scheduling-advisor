import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// Stand-ins for the list's first two groups (Upcoming, Recurring) and their entries.
const GROUP_KEYS = ['group-1', 'group-2'] as const
const ENTRY_KEYS = ['entry-1', 'entry-2', 'entry-3'] as const

export default function EventsLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6" aria-busy="true">
        <div className="space-y-4">
          {/* Header row: the h1, then New habit on the right. */}
          <div data-skeleton="header" className="flex min-h-11 items-center gap-4">
            <Skeleton className="mr-auto h-6 w-20" />
            <Skeleton className="h-9 w-28" />
          </div>
          {/* Toolbar: search (its own line on phones), then the Type and Tracking filters. */}
          <div data-skeleton="toolbar" className="flex flex-wrap items-center gap-2">
            <Skeleton className="h-11 w-full sm:w-auto sm:flex-1" />
            <Skeleton className="h-11 flex-1 sm:w-36 sm:flex-none" />
            <Skeleton className="h-11 flex-1 sm:w-40 sm:flex-none" />
          </div>
          {/* The groups: a 44px heading toggle over entries laid out like the entry card. */}
          <div data-skeleton="groups" className="space-y-6">
            {GROUP_KEYS.map((group) => (
              <div key={group} data-skeleton="group" className="space-y-2">
                <div data-skeleton="group-head" className="flex min-h-11 items-center gap-2">
                  <Skeleton className="size-4 rounded-sm" />
                  <Skeleton className="h-4 w-24" />
                </div>
                {ENTRY_KEYS.map((entry) => (
                  <div
                    key={entry}
                    data-skeleton="entry"
                    className="border-border grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b py-3 first:pt-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem_auto_auto] sm:gap-x-4"
                  >
                    <div className="flex min-h-11 min-w-0 items-center gap-2">
                      <Skeleton className="size-3 shrink-0 rounded-full" />
                      <Skeleton className="h-4 flex-1" />
                    </div>
                    <Skeleton className="h-6 w-11 rounded-full sm:col-start-4 sm:row-start-1" />
                    <Skeleton className="col-span-2 h-4 w-3/4 sm:col-span-1 sm:col-start-2 sm:row-start-1" />
                    <Skeleton className="h-2 w-full max-w-48 sm:col-start-3 sm:row-start-1" />
                    <Skeleton className="h-8 w-24 sm:col-start-5 sm:row-start-1" />
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
    </ViewTransition>
  )
}
