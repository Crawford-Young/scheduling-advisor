import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'
import { GEAR_GROUPS } from '@/lib/gear'

/** The Me page's shape: profile card, "What friends see", "My gear", Account rows, Sign out. */
export default function MeLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-2xl space-y-6" aria-busy="true">
        <div className="flex items-center gap-4">
          <Skeleton className="size-12 shrink-0 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-6 w-40 rounded-md" />
            <Skeleton className="h-4 w-28 rounded-md" />
          </div>
        </div>
        <div className="space-y-px">
          <Skeleton className="h-15 w-full rounded-md" />
          <Skeleton className="h-15 w-full rounded-md" />
        </div>
        <div data-skeleton="gear" className="space-y-4">
          <Skeleton className="h-6 w-24 rounded-md" />
          {GEAR_GROUPS.map((group) => (
            <div key={group} className="space-y-2">
              <Skeleton className="h-5 w-20 rounded-md" />
              <div className="flex flex-wrap gap-2">
                <Skeleton className="h-11 w-28 rounded-full" />
                <Skeleton className="h-11 w-36 rounded-full" />
              </div>
            </div>
          ))}
          <Skeleton className="h-11 w-full rounded-md" />
        </div>
        <div className="space-y-px">
          <Skeleton className="h-12 w-full rounded-md" />
          <Skeleton className="h-12 w-full rounded-md" />
          <Skeleton className="h-12 w-full rounded-md" />
          <Skeleton className="h-12 w-full rounded-md" />
          <Skeleton className="h-12 w-full rounded-md" />
          <Skeleton className="h-12 w-full rounded-md" />
        </div>
      </div>
    </ViewTransition>
  )
}
