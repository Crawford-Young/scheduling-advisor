/** The event the calendar shall show and open next, asked for from outside its tab. */
import { create } from 'zustand'

import type { ScheduleEvent } from '@/pure/types'

export interface EventToOpen {
  /** Null when there is none. The calendar takes it once it is in front. */
  readonly event: ScheduleEvent | null
}

export const useEventToOpen = create<EventToOpen>(() => ({ event: null }))

export function setEventToOpen(event: ScheduleEvent | null): void {
  useEventToOpen.setState({ event })
}
