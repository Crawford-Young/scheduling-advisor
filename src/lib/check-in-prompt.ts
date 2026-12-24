// When the calendar shows the evening "Check in on today" card (cybond-specs#29
// follow-up): pure and client-safe, every time read in the viewer's own zone.
import { zonedDayBounds } from '@/lib/day-check-in'
import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

/** The local hour from which the card shows even while an event still runs. */
export const CHECK_IN_PROMPT_HOUR = 18

/** localStorage key prefix for a dismissal; the user id and the local date follow it. */
export const CHECK_IN_PROMPT_DISMISSED_PREFIX = 'cybond:check-in-prompt-dismissed:'

/** One of the day's events, as the calendar page hands it to the card. */
export interface CheckInPromptEvent {
  readonly start: string
  readonly end: string
}

const DATE_PART_LENGTH = 2

function pad(value: number): string {
  return String(value).padStart(DATE_PART_LENGTH, '0')
}

/** The viewer's calendar date, `YYYY-MM-DD`, in `timeZone`. */
export function localDateKey(now: Date, timeZone: string): string {
  const { year, month, day } = zonedWallClock(timeZone, now)
  return `${year}-${pad(month + 1)}-${pad(day)}`
}

/**
 * The storage key that hides the card for one user on one local date, so one
 * account's dismissal never hides another's card in the same browser.
 */
export function checkInPromptDismissedKey(userId: string, date: string): string {
  return `${CHECK_IN_PROMPT_DISMISSED_PREFIX}${userId}:${date}`
}

/**
 * When the card may first show today: the end of the last event starting
 * today, or `CHECK_IN_PROMPT_HOUR` local, whichever is first. Null with no
 * event today, since there is nothing to check in on.
 */
function promptStart(
  now: Date,
  timeZone: string,
  events: readonly CheckInPromptEvent[],
): number | null {
  const { start, end } = zonedDayBounds(now, timeZone)
  const ends = events
    .filter((e) => {
      const startMs = Date.parse(e.start)
      return startMs >= start.getTime() && startMs < end.getTime()
    })
    .map((e) => Date.parse(e.end))
  if (ends.length === 0) return null
  const { year, month, day } = zonedWallClock(timeZone, now)
  const evening = wallClockToUtc(timeZone, year, month, day, CHECK_IN_PROMPT_HOUR, 0, 0, 0)
  return Math.min(evening.getTime(), Math.max(...ends))
}

/**
 * Whether the calendar shows the check-in card at `now`: today's check-in is
 * not saved, the viewer has not dismissed it today (`dismissedDate` is the
 * local date of the stored dismissal, if any), and the day has events and is
 * over or into the evening.
 */
export function shouldPromptCheckIn(
  now: Date,
  timeZone: string,
  events: readonly CheckInPromptEvent[],
  checkedIn: boolean,
  dismissedDate: string | null,
): boolean {
  if (checkedIn || dismissedDate === localDateKey(now, timeZone)) return false
  const startsAt = promptStart(now, timeZone, events)
  return startsAt !== null && now.getTime() >= startsAt
}
