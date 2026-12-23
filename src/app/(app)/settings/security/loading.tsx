import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

const ROW_SKELETONS = 3

export default function SecurityLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-2xl">
        <div data-testid="security-skeleton" className="space-y-4">
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-8 w-40" />
          {Array.from({ length: ROW_SKELETONS }).map((_, i) => (
            <Skeleton key={i} className="h-14 rounded-md" />
          ))}
        </div>
      </div>
    </ViewTransition>
  )
}
