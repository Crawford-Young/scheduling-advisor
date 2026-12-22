import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'

// Mirrors the page as the sidebar opens it: the title, the Today check-in, then
// Your days.
export default function CheckInLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="mx-auto max-w-2xl space-y-6">
          <div data-testid="header-skeleton" className="space-y-2">
            <Skeleton className="h-8 w-48" />
          </div>
          <div data-testid="today-skeleton" className="space-y-4">
            <Skeleton className="h-7 w-56" />
            <Skeleton className="h-40 w-full" />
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
