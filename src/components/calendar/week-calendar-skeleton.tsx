import * as React from 'react'
import type { AsleepRowsByWidth } from '@/lib/calendar-asleep-rows'
import { windowHours } from '@/lib/calendar-windows'
import { Skeleton, type WeekCalendarViewProps } from '@/lib/ui'
import { cn } from '@/lib/utils'

// Library defaults and rendered heights (`WeekCalendarView` in
// @crawfordyoung/ui's dist), mirrored so the skeleton takes the calendar's
// own height: nav bar 45 px, day header 49 px, all-day row 24 px with at most
// one all-day chip per day (each extra chip on a day adds 17 px), 56 px rows. On
// a touch screen a chip that opens its event (`onEventClick`) is 44 px tall, so
// that all-day row is 51 px and each extra chip adds 46 px.
const LIBRARY_HOUR_HEIGHT_PX = 56
const LIBRARY_HOUR_COUNT = 14
const HOURS_PER_DAY = 24
const DAYS_PER_WEEK = 7

/** The props that decide the skeleton's shape. */
type SkeletonShapeProp =
  | 'events'
  | 'hourCount'
  | 'hourHeight'
  | 'sleepEnabled'
  | 'dayWindows'
  | 'onEventClick'
  | 'className'

export interface WeekCalendarSkeletonProps extends Pick<WeekCalendarViewProps, SkeletonShapeProp> {
  /** No library nav row: the app's own header (`CalendarNavigator`) drives the range. */
  readonly hideNav?: boolean
  /** The "N while asleep" rows the calendar will open with (`asleepRowsByWidth`); none when absent. */
  readonly asleepRows?: AsleepRowsByWidth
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
    const { from, to } = windowHours(dayWindows)
    return to - from
  }
  return hourCount
}

/**
 * The place of one "N while asleep" row (#819), in the library's own box: 2 px
 * around a marker 24 px tall, 44 px on a touch screen, and a border under the
 * row over the grid. Only the server's width-blind render draws it, so a row
 * one width opens without is hidden there by CSS.
 */
function AsleepRowSkeleton({
  side,
  rows,
}: {
  readonly side: 'before' | 'after'
  readonly rows: AsleepRowsByWidth | undefined
}): React.JSX.Element | null {
  const phone = rows?.phone[side] === true
  const desktop = rows?.desktop[side] === true
  if (!phone && !desktop) return null
  return (
    <div
      data-asleep-row={side}
      className={cn(
        'shrink-0 p-0.5',
        side === 'before' && 'border-b',
        !phone && 'max-md:hidden',
        !desktop && 'md:hidden',
      )}
    >
      <Skeleton className="h-6 w-full [@media(pointer:coarse)]:h-11" />
    </div>
  )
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
          className={cn(
            'h-[24px] shrink-0 border-b px-2 py-1',
            props.onEventClick && '[@media(pointer:coarse)]:h-[51px]',
          )}
        >
          <Skeleton className="h-full w-full" />
        </div>
      )}
      <AsleepRowSkeleton side="before" rows={props.asleepRows} />
      <div
        data-testid="week-calendar-skeleton-grid"
        className="shrink-0 p-2"
        style={{ height: `${effectiveHourCount(props) * hourHeight}px` }}
      >
        <Skeleton className="h-full w-full" />
      </div>
      <AsleepRowSkeleton side="after" rows={props.asleepRows} />
    </div>
  )
}

/**
 * Zone-free stand-in for `CalendarNavigator`'s header: ONE 44 px row at every
 * width (#803), 16 px over the grid as the header is. Below md the view menu
 * and Add sit in the row too (cybond-specs#18), so the placeholder is one
 * full-width bar; from md it is the steps and title, then the controls (the
 * switcher, the sleeping-hours switch and Add) at the row's end.
 */
export function CalendarHeaderSkeleton(): React.JSX.Element {
  return (
    <div
      data-testid="calendar-header-skeleton"
      aria-hidden="true"
      className="mb-4 flex h-11 items-center gap-2"
    >
      <Skeleton className="h-11 w-72 max-md:w-full" />
      <Skeleton className="ml-auto h-11 w-72 max-md:hidden" />
    </div>
  )
}

/**
 * What the calendar page draws before hydration and while the route loads:
 * `CalendarNavigator`'s shape (the header over a nav-less grid; the month
 * calendar is the title's popover, so there is no side column, cybond-specs#47).
 */
export function CalendarViewSkeleton(props: WeekCalendarSkeletonProps): React.JSX.Element {
  return (
    <div className="flex grow flex-col">
      <div className="@container flex min-w-0 grow flex-col">
        <CalendarHeaderSkeleton />
        <WeekCalendarSkeleton {...props} hideNav />
      </div>
    </div>
  )
}
