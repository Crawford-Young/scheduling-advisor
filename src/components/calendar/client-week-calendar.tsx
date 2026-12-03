'use client'
import * as React from 'react'
import { Skeleton, WeekCalendarView, type WeekCalendarViewProps } from '@/lib/ui'
import { useIsClient } from '@/hooks/use-is-client'

// Library defaults and constants (`WeekCalendarView` in @crawfordyoung/ui's
// dist), mirrored so the skeleton takes the calendar's own height.
const LIBRARY_HOUR_HEIGHT_PX = 56
const LIBRARY_HOUR_COUNT = 14
const HOURS_PER_DAY = 24
const DAYS_PER_WEEK = 7

/**
 * The row count `WeekCalendarView` will draw: a full day with sleep zones on,
 * else the union of seven per-day windows rounded outward, else `hourCount`
 * (a window list that is not seven long is ignored, as in the library).
 */
function effectiveHourCount({
  sleepEnabled,
  dayWindows,
  hourCount = LIBRARY_HOUR_COUNT,
}: WeekCalendarViewProps): number {
  if (sleepEnabled) return HOURS_PER_DAY
  if (dayWindows?.length === DAYS_PER_WEEK) {
    const wake = Math.min(...dayWindows.map((w) => w.wake))
    const sleep = Math.max(...dayWindows.map((w) => w.sleep))
    return Math.ceil(sleep) - Math.floor(wake)
  }
  return hourCount
}

function WeekCalendarSkeleton(props: WeekCalendarViewProps): React.JSX.Element {
  const hourHeight = props.hourHeight ?? LIBRARY_HOUR_HEIGHT_PX
  return (
    <div
      data-testid="week-calendar-skeleton"
      aria-hidden="true"
      className="bg-card flex flex-col overflow-hidden rounded-md border"
    >
      {/* Nav bar, then the day-header row, at the library's rendered heights. */}
      <div className="flex h-[45px] items-center border-b px-2">
        <Skeleton className="h-6 w-40" />
      </div>
      <div className="h-[49px] border-b p-2">
        <Skeleton className="h-full w-full" />
      </div>
      <div
        data-testid="week-calendar-skeleton-grid"
        className="p-2"
        style={{ height: `${effectiveHourCount(props) * hourHeight}px` }}
      >
        <Skeleton className="h-full w-full" />
      </div>
    </div>
  )
}

/**
 * The ONE way the app renders `WeekCalendarView` (issue #98). Everything the
 * library draws — chip times and positions, day membership, the today column,
 * the now line, and the default week when `defaultWeekStart` is absent — is
 * read through local `Date` getters, i.e. in the zone of whatever renders it.
 * A server render uses the SERVER's zone (UTC on Vercel), so hydrating it in
 * the viewer's zone was a hydration mismatch with wrong times on first paint.
 * The server and the hydration pass therefore render a shape-matched skeleton;
 * the calendar mounts once on the client, where the zone is the viewer's.
 *
 * resyncToken semantics are unchanged: `useIsClient` never flips back to
 * false, so the calendar mounts exactly once and is never remounted — every
 * re-seed still goes through a `resyncToken` identity change, and in-calendar
 * week navigation survives. `defaultWeekStart` (the validated `?week=`) seeds
 * the first client render as before; when absent, the library picks the
 * current week in the viewer's zone.
 */
export function ClientWeekCalendar(props: WeekCalendarViewProps): React.JSX.Element {
  const isClient = useIsClient()
  if (!isClient) return <WeekCalendarSkeleton {...props} />
  return <WeekCalendarView {...props} />
}
