import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// How many sections the gear is drawn with: the real count (one per series marked "Uses gear",
// then Other) is not known while loading, so an activity and Other stand in.
const GEAR_SKELETON_SECTIONS = ['activity', 'other'] as const

/** The Me page's shape: profile card, "What friends see", "My gear", theme, Account rows, Sign out. */
export default function MeLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-2xl space-y-6" aria-busy="true">
        <div className="bg-card space-y-2 rounded-xl border p-4">
          <div className="flex items-center gap-4">
            <Skeleton className="size-12 shrink-0 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-6 w-40 rounded-md" />
              <Skeleton className="h-4 w-28 rounded-md" />
            </div>
          </div>
          <div className="flex gap-4">
            <Skeleton className="h-11 w-20 rounded-md" />
            <Skeleton className="h-11 w-24 rounded-md" />
          </div>
        </div>
        <div className="space-y-px">
          <Skeleton className="h-15 w-full rounded-md" />
          <Skeleton className="h-15 w-full rounded-md" />
        </div>
        <div data-skeleton="gear" className="space-y-4">
          <Skeleton className="h-6 w-24 rounded-md" />
          <div className="space-y-6">
            {GEAR_SKELETON_SECTIONS.map((section) => (
              <div key={section} data-skeleton="gear-section" className="space-y-2">
                <Skeleton className="h-5 w-20 rounded-md" />
                <div className="flex flex-wrap gap-2">
                  <Skeleton className="h-11 w-28 rounded-full" />
                  <Skeleton className="h-11 w-36 rounded-full" />
                </div>
                <div className="flex items-center gap-2">
                  <Skeleton className="h-11 min-w-0 flex-1 rounded-md" />
                  <Skeleton className="h-11 w-20 shrink-0 rounded-md" />
                </div>
              </div>
            ))}
          </div>
        </div>
        <div data-skeleton="theme" className="flex items-center justify-between py-2">
          <Skeleton className="h-5 w-14 rounded-md" />
          <Skeleton className="h-11 w-64 rounded-md" />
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
