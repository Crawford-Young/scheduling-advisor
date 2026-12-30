/** The way from an event on Today or in the calendar to its session. */
import { router } from 'expo-router'

import type { ScheduleEvent } from '@/pure/types'

/** Whether there is anything to do or to answer. */
export function hasSession({ hasPlan, tracked }: ScheduleEvent): boolean {
  return hasPlan || tracked
}

/** What the button says. */
export function sessionLabel({ hasPlan }: ScheduleEvent): string {
  return hasPlan ? 'Open session' : 'Check in'
}

export function openSession({ id }: ScheduleEvent): void {
  // Unlike push, a second tap on the way does not open the screen twice.
  router.navigate({ pathname: '/session/[eventId]', params: { eventId: id } })
}
