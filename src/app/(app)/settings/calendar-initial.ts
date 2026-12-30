import type { calendarPrefs } from '@/db/schema'
import { DEFAULT_SLEEP_MINUTES, DEFAULT_WAKE_MINUTES } from '@/lib/calendar-windows'
import type { CalendarInitial } from './calendar-section'

type StoredCalendarPrefs = Pick<
  typeof calendarPrefs.$inferSelect,
  | 'workingHoursStart'
  | 'workingHoursEnd'
  | 'use24h'
  | 'dayOverrides'
  | 'ttlDays'
  | 'defaultVisibility'
  | 'shareDetailsByDefault'
>

/**
 * What the Calendar section shows for a stored prefs row, or for none. Used by
 * the page and again by the form after a save, so both read a row alike.
 */
export function calendarInitial(prefs: StoredCalendarPrefs | null): CalendarInitial {
  return {
    initialWakeMinutes: prefs?.workingHoursStart ?? DEFAULT_WAKE_MINUTES,
    initialSleepMinutes: prefs?.workingHoursEnd ?? DEFAULT_SLEEP_MINUTES,
    initialUse24h: prefs?.use24h ?? false,
    initialDayOverrides: prefs?.dayOverrides ?? {},
    initialTtlDays: prefs?.ttlDays ?? null,
    initialDefaultVisibility: prefs?.defaultVisibility ?? 'private',
    initialShareDetailsByDefault: prefs?.shareDetailsByDefault ?? false,
  }
}
