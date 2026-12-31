import { startShownIn } from '@/lib/all-day-span'
import { weekParamFromDate } from '@/lib/calendar-week-param'
import { browserTimeZone } from '@/lib/profile-hour-window'

/** A session's stored time, as the page hands it to the browser. */
export interface SessionTime {
  /** ISO instant. */
  readonly startAt: string
  /** ISO instant, or null when the event has no end. */
  readonly endAt: string | null
  readonly allDay: boolean
}

/** The start to show in this browser's zone; an all-day session keeps its own day. */
export function sessionStart({ startAt, endAt, allDay }: SessionTime): Date {
  const end = endAt === null ? null : new Date(endAt)
  return startShownIn(browserTimeZone(), { startAt: new Date(startAt), endAt: end, allDay })
}

/** The calendar's `date=` for the day the session is drawn on. */
export function sessionDayParam(time: SessionTime): string {
  return weekParamFromDate(sessionStart(time))
}
