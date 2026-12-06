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
  /**
   * The three-day phone view: below `md` its Days nav (44 px buttons + 8 px
   * above and below, `ThreeDayWeekView`) sits above the bordered calendar in
   * place of the library's 45 px nav bar inside it.
   */
  readonly threeDayOnPhones?: boolean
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
  const calendar = (
    <div
      data-testid="week-calendar-skeleton"
      aria-hidden="true"
      className={cn('bg-card flex flex-col overflow-auto rounded-md border', props.className)}
    >
      <div
        data-testid="week-calendar-skeleton-nav"
        className={cn(
          'flex h-[45px] shrink-0 items-center border-b px-2',
          props.threeDayOnPhones && 'max-md:hidden',
        )}
      >
        <Skeleton className="h-6 w-40" />
      </div>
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
  if (!props.threeDayOnPhones) return calendar
  return (
    <div>
      <div
        data-testid="week-calendar-skeleton-days-nav"
        aria-hidden="true"
        className="flex h-[60px] items-center md:hidden"
      >
        <Skeleton className="h-6 w-full" />
      </div>
      {calendar}
    </div>
  )
}
