import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

/** The Me page's shape: profile card, "What friends see", Account rows, Sign out. */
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
        <div className="space-y-px">
          <Skeleton className="h-12 w-full rounded-md" />
          <Skeleton className="h-12 w-full rounded-md" />
          <Skeleton className="h-12 w-full rounded-md" />
          <Skeleton className="h-12 w-full rounded-md" />
        </div>
      </div>
    </ViewTransition>
  )
}
