import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

const GOAL_SKELETONS = 3

export default function GoalsLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6">
        <div data-testid="goals-skeleton" className="space-y-4">
          <div className="flex items-center gap-4">
            <Skeleton className="h-7 flex-1" />
            <Skeleton className="h-10 w-28" />
          </div>
          {Array.from({ length: GOAL_SKELETONS }).map((_, i) => (
            <Skeleton key={i} className="h-32 rounded-lg" />
          ))}
        </div>
      </div>
    </ViewTransition>
  )
}
