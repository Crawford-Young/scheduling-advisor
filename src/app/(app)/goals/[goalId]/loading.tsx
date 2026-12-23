import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

const TARGET_SKELETONS = 2

export default function GoalLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6">
        <div data-testid="goal-skeleton" className="space-y-4">
          <Skeleton className="h-11 w-20" />
          <div className="flex items-center gap-4">
            <Skeleton className="h-7 flex-1" />
            <Skeleton className="h-10 w-44" />
          </div>
          <Skeleton className="h-2 rounded-full" />
          <div className="grid gap-4 md:grid-cols-2">
            {Array.from({ length: TARGET_SKELETONS }).map((_, i) => (
              <Skeleton key={i} className="h-72 rounded-lg" />
            ))}
          </div>
          <Skeleton className="h-64 rounded-lg" />
        </div>
      </div>
    </ViewTransition>
  )
}
