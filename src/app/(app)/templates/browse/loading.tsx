import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

const ROW_SKELETONS = 6

export default function BrowseTemplatesLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-2xl">
        <div data-testid="browse-templates-skeleton" className="space-y-4">
          <Skeleton className="h-11 w-28 md:h-9" />
          <Skeleton className="h-8 w-52" />
          <Skeleton className="h-11" />
          {Array.from({ length: ROW_SKELETONS }).map((_, i) => (
            <Skeleton key={i} className="h-14 rounded-md" />
          ))}
        </div>
      </div>
    </ViewTransition>
  )
}
