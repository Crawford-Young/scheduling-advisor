import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'
import { CalendarViewSkeleton } from '@/components/calendar/week-calendar-skeleton'
import { calendarDayWindows } from '@/lib/calendar-windows'

const NO_EVENTS: readonly never[] = []

// The page's shape with no prefs row: the one-row toolbar (the sleep toggle
// 16px from the 44px Add button, 220px together; below md both sit in the
// view header, so the row is gone there), then what CalendarClient
// renders before hydration (the view header's placeholder over a nav-less
// grid), at the default 07:00–23:00 windows. A user whose saved hours (or an
// all-day event) differ from that still sees the grid resize once when the
// page streams in.
export default function CalendarLoading() {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto flex min-h-full max-w-5xl flex-col space-y-6">
        <div className="mb-4 flex h-11 justify-end max-md:hidden">
          <Skeleton className="h-11 w-55" />
        </div>
        <CalendarViewSkeleton events={NO_EVENTS} dayWindows={calendarDayWindows(null)} />
      </div>
    </ViewTransition>
  )
}
