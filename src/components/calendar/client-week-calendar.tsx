'use client'
import * as React from 'react'
import { WeekCalendarView, type WeekCalendarViewProps } from '@/lib/ui'
import { useIsClient } from '@/hooks/use-is-client'
import { WeekCalendarSkeleton } from '@/components/calendar/week-calendar-skeleton'

export interface ClientWeekCalendarProps extends WeekCalendarViewProps {}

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
 * false, so this wrapper itself never remounts the calendar — every re-seed
 * still goes through a `resyncToken` identity change, and in-calendar range
 * navigation survives. A caller may remount it deliberately with a `key`
 * (the profile week view does, on a week change the calendar did not
 * report). An uncontrolled calendar seeds from `defaultWeekStart` (when
 * absent, the library picks the current week in the viewer's zone); a
 * controlled one (`date`, the calendar page) follows it.
 */
export function ClientWeekCalendar(props: ClientWeekCalendarProps): React.JSX.Element {
  const isClient = useIsClient()
  if (!isClient) return <WeekCalendarSkeleton {...props} />
  return <WeekCalendarView {...props} />
}
