import type { calendarPrefs } from '@/db/schema'
import {
  DEFAULT_SLEEP_MINUTES,
  DEFAULT_WAKE_MINUTES,
  MAX_DISPLAY_MINUTES,
} from '@/lib/calendar-windows'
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
    // TimeInput has no 24:00 representation; migrated hour-24 (1440) rows clamp to 23:59.
    initialSleepMinutes: Math.min(
      prefs?.workingHoursEnd ?? DEFAULT_SLEEP_MINUTES,
      MAX_DISPLAY_MINUTES,
    ),
    initialUse24h: prefs?.use24h ?? false,
    initialDayOverrides: prefs?.dayOverrides ?? {},
    initialTtlDays: prefs?.ttlDays ?? null,
    initialDefaultVisibility: prefs?.defaultVisibility ?? 'private',
    initialShareDetailsByDefault: prefs?.shareDetailsByDefault ?? false,
  }
}
