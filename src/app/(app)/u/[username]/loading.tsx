import * as React from 'react'
import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

export default function ProfileLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6 sm:space-y-8" aria-busy="true">
        <div className="space-y-4 sm:space-y-0">
          <div className="space-y-3">
            <div className="flex items-center gap-4">
              <Skeleton className="size-16 rounded-full" />
              <div className="space-y-2">
                <Skeleton className="h-8 w-40" />
                <Skeleton className="h-5 w-24" />
              </div>
            </div>
            <Skeleton className="h-5 w-full" data-testid="profile-loading-bio" />
            <Skeleton className="h-5 w-32" data-testid="profile-loading-member-since" />
          </div>
          {/* The phone-only full-width action row (h-11); from sm the action sits beside the name. */}
          <Skeleton className="h-11 w-full sm:hidden" data-testid="profile-loading-action" />
        </div>
        <Skeleton className="h-96 w-full rounded-xl" />
      </div>
    </ViewTransition>
  )
}
