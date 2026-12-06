import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

/** Three subscription tiers and three one-time packs on the page. */
const OFFER_ROW_COUNT = 3
const OFFER_SECTION_COUNT = 2

export default function TokensLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6" aria-busy="true">
        {/* Balance header line */}
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-6 w-36" />
          <Skeleton className="h-8 w-24" />
        </div>
        {Array.from({ length: OFFER_SECTION_COUNT }, (_, section) => (
          <div key={section} className="space-y-2">
            <Skeleton className="h-6 w-48" />
            <div className="space-y-2 sm:grid sm:grid-cols-3 sm:gap-4 sm:space-y-0">
              {Array.from({ length: OFFER_ROW_COUNT }, (_, row) => (
                <Skeleton key={row} className="h-15 w-full sm:h-32 sm:rounded-xl" />
              ))}
            </div>
          </div>
        ))}
        <div className="space-y-2">
          <Skeleton className="h-6 w-36" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      </div>
    </ViewTransition>
  )
}
