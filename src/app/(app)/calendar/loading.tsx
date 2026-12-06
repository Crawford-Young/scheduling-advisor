import { ViewTransition } from 'react'
import { Skeleton } from '@/lib/ui'
import { WeekCalendarSkeleton } from '@/components/calendar/week-calendar-skeleton'
import { calendarDayWindows } from '@/lib/calendar-windows'

const NO_EVENTS: readonly never[] = []

// The page's shape with no prefs row: the one-row toolbar (the sleep toggle
// 16px from the 44px Add button, 172px together), then the same skeleton
// ClientWeekCalendar renders before hydration (below md, the phone Days nav
// row above the bordered calendar), at the default 09:00–17:00 windows. A
// user whose saved hours (or an all-day event) differ from that still sees
// the grid resize once when the page streams in.
export default function CalendarLoading() {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="mb-4 flex h-11 justify-end">
          <Skeleton className="h-11 w-43" />
        </div>
        <WeekCalendarSkeleton
          threeDayOnPhones
          events={NO_EVENTS}
          dayWindows={calendarDayWindows(null)}
        />
      </div>
    </ViewTransition>
  )
}
