import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

export default function NewGoalLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div data-testid="new-goal-skeleton" className="mx-auto max-w-2xl space-y-6">
        <Skeleton className="h-7 w-40" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-96 w-full rounded-lg" />
      </div>
    </ViewTransition>
  )
}
