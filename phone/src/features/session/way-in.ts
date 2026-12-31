/** The way from an event on Today or in the calendar to its session. */
import { router } from 'expo-router'

import type { ScheduleEvent } from '@/pure/types'

/**
 * Whether an event's details lead to its session, answered or not. A check-in with exercises
 * whose plan is gone stays as it is: Cybond takes no plain answer over it.
 */
export function hasSession({ hasPlan, tracked, checkIn }: ScheduleEvent): boolean {
  return hasPlan || (tracked && checkIn?.kind !== 'session')
}

/** What the button says. */
export function sessionLabel({ hasPlan }: ScheduleEvent): string {
  return hasPlan ? 'Open session' : 'Check in'
}

export function openSession({ id }: ScheduleEvent): void {
  // Never the same session twice, which would be two screens over one kept run. One that is under
  // another comes to the front as it was left.
  router.navigate(
    { pathname: '/session/[eventId]', params: { eventId: id } },
    { dangerouslySingular: true },
  )
}
