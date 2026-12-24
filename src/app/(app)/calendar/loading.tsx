import { ViewTransition } from 'react'
import { CalendarViewSkeleton } from '@/components/calendar/week-calendar-skeleton'
import { calendarDayWindows } from '@/lib/calendar-windows'

const NO_EVENTS: readonly never[] = []

// The page's shape with no prefs row: what CalendarClient renders before
// hydration (the view header's one-row placeholder, which stands for every
// control since #803, over a nav-less grid), at the default 07:00–23:00
// windows. A user whose saved hours differ from that, or who has an all-day or
// an asleep event in range (`asleepRowsByWidth`, which needs the events),
// still sees the grid resize once when the page streams in.
export default function CalendarLoading(): React.JSX.Element {
  return (
    <ViewTransition exit="reveal-exit">
      <div className="flex min-h-full flex-col space-y-6">
        <CalendarViewSkeleton events={NO_EVENTS} dayWindows={calendarDayWindows(null)} />
      </div>
    </ViewTransition>
  )
}
