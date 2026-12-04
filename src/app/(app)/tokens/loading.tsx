import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

/** Three subscription tiers and three one-time packs on the page. */
const OFFER_CARD_COUNT = 3
const OFFER_SECTION_COUNT = 2

export default function TokensLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6" aria-busy="true">
        <Skeleton className="h-40 w-full rounded-xl" />
        {Array.from({ length: OFFER_SECTION_COUNT }, (_, section) => (
          <div key={section} className="space-y-4">
            <Skeleton className="h-6 w-48" />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              {Array.from({ length: OFFER_CARD_COUNT }, (_, card) => (
                <Skeleton key={card} className="h-40 rounded-xl" />
              ))}
            </div>
          </div>
        ))}
        <div className="space-y-4">
          <Skeleton className="h-6 w-36" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      </div>
    </ViewTransition>
  )
}
