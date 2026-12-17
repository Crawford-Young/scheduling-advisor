import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

const ROW_SKELETONS = 3

export default function TemplatesLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-2xl">
        <div data-testid="templates-skeleton" className="space-y-4">
          {/* The back link to Me, at BackLink's size. */}
          <Skeleton className="h-8 w-16 max-md:h-11" />
          <Skeleton className="h-8 w-40" />
          <div className="flex justify-end">
            <Skeleton className="h-10 w-36" />
          </div>
          {Array.from({ length: ROW_SKELETONS }).map((_, i) => (
            <Skeleton key={i} className="h-14 rounded-md" />
          ))}
        </div>
      </div>
    </ViewTransition>
  )
}
