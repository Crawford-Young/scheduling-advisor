import * as React from 'react'
import { Skeleton, type WeekCalendarViewProps } from '@/lib/ui'
import { cn } from '@/lib/utils'

// Library defaults and rendered heights (`WeekCalendarView` in
// @crawfordyoung/ui's dist), mirrored so the skeleton takes the calendar's
// own height: nav bar 45 px, day header 49 px, all-day row 24 px with at most
// one all-day chip per day (each extra chip on a day adds 17 px), 56 px rows.
const LIBRARY_HOUR_HEIGHT_PX = 56
const LIBRARY_HOUR_COUNT = 14
const HOURS_PER_DAY = 24
const DAYS_PER_WEEK = 7

/** The props that decide the skeleton's shape. */
type SkeletonShapeProp =
  'events' | 'hourCount' | 'hourHeight' | 'sleepEnabled' | 'dayWindows' | 'className'

export interface WeekCalendarSkeletonProps extends Pick<WeekCalendarViewProps, SkeletonShapeProp> {
  /** No library nav row: the app's own header (`CalendarNavigator`) drives the range. */
  readonly hideNav?: boolean
}

/**
 * The row count `WeekCalendarView` will draw: a full day with sleep zones on,
 * else the union of seven per-day windows rounded outward, else `hourCount`
 * (a window list that is not seven long is ignored, as in the library).
 */
function effectiveHourCount({
  sleepEnabled,
  dayWindows,
  hourCount = LIBRARY_HOUR_COUNT,
}: WeekCalendarSkeletonProps): number {
  if (sleepEnabled) return HOURS_PER_DAY
  if (dayWindows?.length === DAYS_PER_WEEK) {
    const wake = Math.min(...dayWindows.map((w) => w.wake))
    const sleep = Math.max(...dayWindows.map((w) => w.sleep))
    return Math.ceil(sleep) - Math.floor(wake)
  }
  return hourCount
}

/**
 * Zone-free stand-in for `WeekCalendarView`, the same size: what the server
 * and the hydration pass render (`ClientWeekCalendar`), and the calendar
 * route's loading state, so route loading → skeleton → calendar keeps its
 * height. The library draws its all-day row whenever ANY event is all-day,
 * whatever the displayed week, so the skeleton does too.
 */
export function WeekCalendarSkeleton(props: WeekCalendarSkeletonProps): React.JSX.Element {
  const hourHeight = props.hourHeight ?? LIBRARY_HOUR_HEIGHT_PX
  const hasAllDay = props.events.some((e) => e.allDay)
  return (
    <div
      data-testid="week-calendar-skeleton"
      aria-hidden="true"
      className={cn('bg-card flex flex-col overflow-auto rounded-md border', props.className)}
    >
      {!props.hideNav && (
        <div
          data-testid="week-calendar-skeleton-nav"
          className="flex h-[45px] shrink-0 items-center border-b px-2"
        >
          <Skeleton className="h-6 w-40" />
        </div>
      )}
      <div className="h-[49px] shrink-0 border-b p-2">
        <Skeleton className="h-full w-full" />
      </div>
      {hasAllDay && (
        <div
          data-testid="week-calendar-skeleton-all-day"
          className="h-[24px] shrink-0 border-b px-2 py-1"
        >
          <Skeleton className="h-full w-full" />
        </div>
      )}
      <div
        data-testid="week-calendar-skeleton-grid"
        className="shrink-0 p-2"
        style={{ height: `${effectiveHourCount(props) * hourHeight}px` }}
      >
        <Skeleton className="h-full w-full" />
      </div>
    </div>
  )
}

/**
 * Zone-free stand-in for `CalendarNavigator`'s header row (step buttons and
 * Today, the range title, the view switcher; all 44 px), 16 px over the grid
 * as the header is. Below md the header is one row (the view menu and Add
 * sit in it, cybond-specs#18), so the placeholder is one full-width bar. From
 * md, under a 600 px header (its `@container` parent's width: a tablet beside
 * the expanded app sidebar) the switcher takes a full second row, 12 px under
 * the first, so the placeholder is two rows there.
 */
export function CalendarHeaderSkeleton(): React.JSX.Element {
  return (
    <div
      data-testid="calendar-header-skeleton"
      aria-hidden="true"
      className="mb-4 flex h-11 flex-wrap items-center gap-x-2 gap-y-3 md:@max-[600px]:h-[100px]"
    >
      <Skeleton className="h-11 w-72 max-md:w-full" />
      <Skeleton className="h-11 w-full max-md:hidden @min-[600px]:ml-auto @min-[600px]:w-72" />
    </div>
  )
}

/**
 * What the calendar page draws before hydration and while the route loads:
 * `CalendarNavigator`'s shape (the xl mini-month column, 256 px like the
 * library's `MiniMonth`, then the header over a nav-less grid).
 */
export function CalendarViewSkeleton(props: WeekCalendarSkeletonProps): React.JSX.Element {
  return (
    <div className="flex grow flex-col xl:grid xl:grid-cols-[auto_minmax(0,1fr)] xl:gap-6">
      <div aria-hidden="true" className="hidden w-64 xl:block">
        <Skeleton className="h-64 w-full" />
      </div>
      <div className="@container flex min-w-0 grow flex-col">
        <CalendarHeaderSkeleton />
        <WeekCalendarSkeleton {...props} hideNav />
      </div>
    </div>
  )
}
