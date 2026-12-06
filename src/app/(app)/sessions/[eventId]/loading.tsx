import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

const ITEM_SKELETON_COUNT = 3

export default function SessionLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto w-full max-w-2xl space-y-6 lg:max-w-5xl" aria-busy="true">
        <Skeleton className="h-5 w-40" />
        <div className="space-y-2">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-8 w-2/3" />
        </div>
        <Skeleton className="h-5 w-32" />
        <div className="space-y-3">
          {Array.from({ length: ITEM_SKELETON_COUNT }, (_, i) => (
            <Skeleton key={i} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      </div>
    </ViewTransition>
  )
}
