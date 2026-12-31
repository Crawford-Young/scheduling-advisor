import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// Stand-ins for the list's first two groups (Recurring, Upcoming) and their entries.
const GROUP_KEYS = ['group-1', 'group-2'] as const
const ENTRY_KEYS = ['entry-1', 'entry-2', 'entry-3'] as const

export default function EventsLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6" aria-busy="true">
        <div className="space-y-4">
          {/* Header row: the h1, then Merge series and New event on the right. */}
          <div data-skeleton="header" className="flex min-h-11 items-center gap-4">
            <Skeleton className="mr-auto h-6 w-20" />
            <Skeleton data-skeleton="merge" className="h-11 w-36" />
            <Skeleton className="h-11 w-28" />
          </div>
          {/* Toolbar: search and Sort, then the Type and Tracking filters (their own line on phones). */}
          <div data-skeleton="toolbar" className="flex flex-wrap items-center gap-2">
            <Skeleton className="h-11 min-w-0 flex-1" />
            <Skeleton className="h-11 w-32 flex-none" />
            <div data-skeleton="filters" className="grid w-full grid-cols-2 gap-2 sm:contents">
              <Skeleton className="h-11 sm:w-36" />
              <Skeleton className="h-11 sm:w-40" />
            </div>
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
                <div>
                  {ENTRY_KEYS.map((entry) => (
                    <div
                      key={entry}
                      data-skeleton="entry"
                      className="border-border grid grid-cols-[1rem_minmax(0,1fr)_auto_2.75rem] items-center gap-x-2 border-b py-1 last:border-b-0 xl:grid-cols-[2.75rem_minmax(0,2fr)_minmax(0,5fr)_3.5rem_2.75rem_11rem] xl:py-0"
                    >
                      <Skeleton className="col-start-1 row-start-1 size-4 rounded-sm xl:justify-self-center" />
                      <div className="col-span-2 col-start-2 row-start-1 flex min-h-11 min-w-0 items-center gap-2 xl:col-span-1">
                        <Skeleton className="size-3 shrink-0 rounded-full" />
                        <Skeleton className="h-4 flex-1" />
                      </div>
                      <div className="col-span-2 col-start-1 row-start-2 flex min-h-11 items-center xl:col-span-1 xl:col-start-3 xl:row-start-1">
                        <Skeleton className="h-4 w-3/4" />
                      </div>
                      <Skeleton className="col-start-4 row-start-1 h-6 w-11 rounded-full xl:col-start-5" />
                      <Skeleton className="col-span-2 col-start-3 row-start-2 h-8 w-20 justify-self-end xl:col-span-1 xl:col-start-6 xl:row-start-1" />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </ViewTransition>
  )
}
