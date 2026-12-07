import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// Stand-in rows for the first page of the table.
const ROW_KEYS = ['row-1', 'row-2', 'row-3', 'row-4', 'row-5'] as const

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
          {/* Phones: the 44px sort row, then stacked cards ruled like the page's. */}
          <div data-skeleton="sort" className="flex min-h-11 items-center gap-2 sm:hidden">
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-8 w-14" />
            <Skeleton className="h-8 w-14" />
            <Skeleton className="h-8 w-14" />
          </div>
          <div data-skeleton="cards" className="sm:hidden">
            {ROW_KEYS.map((key) => (
              <div
                key={key}
                data-skeleton="card"
                className="border-border space-y-2 border-b py-3 first:pt-0"
              >
                <div className="flex min-h-11 items-center gap-2">
                  <Skeleton className="size-3 shrink-0 rounded-full" />
                  <Skeleton className="h-4 flex-1" />
                  <Skeleton className="h-6 w-20 shrink-0 rounded-full" />
                </div>
                <Skeleton className="h-4 w-3/4" />
                <div className="flex min-h-11 items-center gap-2">
                  <Skeleton className="h-2 flex-1" />
                  <Skeleton className="h-8 w-24 shrink-0" />
                </div>
              </div>
            ))}
          </div>
          {/* From sm: the table, a 44px header row over 60px rows ruled like the library Table. */}
          <div data-skeleton="table" className="hidden w-full overflow-hidden sm:block">
            <div
              data-skeleton="table-head"
              className="border-border flex h-11 items-center gap-6 border-b px-4"
            >
              <Skeleton className="h-3 w-12" />
              <Skeleton className="h-3 w-10" />
              <Skeleton className="h-3 w-12" />
            </div>
            {ROW_KEYS.map((key) => (
              <div
                key={key}
                data-skeleton="row"
                className="border-border flex min-h-15 items-center gap-6 border-b px-4"
              >
                <div className="flex min-w-40 items-center gap-2">
                  <Skeleton className="size-3 shrink-0 rounded-full" />
                  <Skeleton className="h-4 w-32" />
                </div>
                <Skeleton className="h-4 w-16 shrink-0" />
                <Skeleton className="h-4 w-28 shrink-0" />
                <Skeleton className="h-2 w-32 shrink-0" />
                <Skeleton className="h-6 w-11 shrink-0 rounded-full" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </ViewTransition>
  )
}
