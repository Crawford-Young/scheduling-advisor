import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

export default function ReflectionsLoading() {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6">
        <div data-testid="today-skeleton" className="space-y-4">
          <Skeleton className="h-7 w-56" />
          <Skeleton className="h-40 w-full" />
        </div>
        <div className="space-y-4">
          <Skeleton className="h-10 w-full" />
          <div className="space-y-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-40 rounded-lg" />
            ))}
          </div>
        </div>
        <div data-testid="your-days-skeleton" className="space-y-4">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="h-40 w-full" />
        </div>
      </div>
    </ViewTransition>
  )
}
