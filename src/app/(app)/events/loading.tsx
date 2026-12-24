import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// Stand-ins for the list's first two groups (Recurring, Upcoming) and their entries.
const GROUP_KEYS = ['group-1', 'group-2'] as const
const ENTRY_KEYS = ['entry-1', 'entry-2', 'entry-3'] as const
const CHIP_KEYS = ['chip-1', 'chip-2', 'chip-3'] as const

export default function EventsLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6" aria-busy="true">
        <div className="space-y-4">
          {/* Header row: the h1, then Merge series and New habit on the right. */}
          <div data-skeleton="header" className="flex min-h-11 items-center gap-4">
            <Skeleton className="mr-auto h-6 w-20" />
            <Skeleton data-skeleton="merge" className="h-11 w-36" />
            <Skeleton className="h-9 w-28" />
          </div>
          {/* Toolbar: search, then the Type, Tracking and Sort filters (a grid on phones). */}
          <div data-skeleton="toolbar" className="flex flex-wrap items-center gap-2">
            <Skeleton className="h-11 w-full sm:w-auto sm:flex-1" />
            <div data-skeleton="filters" className="grid w-full grid-cols-2 gap-2 sm:contents">
              <Skeleton className="h-11 sm:w-36" />
              <Skeleton className="h-11 sm:w-40" />
              <Skeleton className="col-span-2 h-11 sm:w-32" />
            </div>
          </div>
          {/* The list: jump chips, then the groups 24px apart. */}
          <div className="space-y-6">
            <div data-skeleton="chips" className="flex flex-wrap gap-2">
              {CHIP_KEYS.map((chip) => (
                <Skeleton key={chip} className="h-11 w-24 rounded-full" />
              ))}
            </div>
            {/* The groups: a 44px heading toggle over entries laid out like the entry card. */}
            <div data-skeleton="groups" className="space-y-6">
              {GROUP_KEYS.map((group) => (
                // Bordered like the group card, without its fill: the shimmer is that colour.
                <div
                  key={group}
                  data-skeleton="group"
                  className="bg-card rounded-xl border px-4 py-2 shadow"
                >
                  <div data-skeleton="group-head" className="flex min-h-11 items-center gap-2">
                    <Skeleton className="size-4 rounded-sm" />
                    <Skeleton className="h-4 w-24" />
                  </div>
                  {/* Its own parent, so `first:pt-0` meets the first entry as in the list. */}
                  <div>
                    {ENTRY_KEYS.map((entry) => (
                      <div
                        key={entry}
                        data-skeleton="entry"
                        className="border-border grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b py-3 first:pt-0 last:border-b-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem_auto_auto] lg:gap-x-4"
                      >
                        <div className="flex min-h-11 min-w-0 items-center gap-2">
                          <Skeleton className="size-3 shrink-0 rounded-full" />
                          <Skeleton className="h-4 flex-1" />
                        </div>
                        <Skeleton className="h-6 w-11 rounded-full lg:col-start-4 lg:row-start-1" />
                        <Skeleton className="col-span-2 h-4 w-3/4 lg:col-span-1 lg:col-start-2 lg:row-start-1" />
                        <Skeleton className="h-2 w-full max-w-48 lg:col-start-3 lg:row-start-1" />
                        <Skeleton className="h-8 w-24 lg:col-start-5 lg:row-start-1" />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </ViewTransition>
  )
}
