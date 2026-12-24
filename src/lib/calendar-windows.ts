import { reportMessage } from '@/lib/report-error'
import { dayOverridesSchema, type CalendarDayOverrides } from '@/lib/schemas/calendar-prefs'

// Defaults are minutes-since-midnight: 07:00 wake, 23:00 sleep (cybond-specs#15).
// The calendar_prefs columns still default to 540/1020 in the database, so any
// insert that can create a prefs row must pass these explicitly.
export const DEFAULT_WAKE_MINUTES = 420
export const DEFAULT_SLEEP_MINUTES = 1380

// TimeInput has no 24:00 representation — the latest displayable/persistable sleep time is
// 23:59. Rows migrated from the old hour-24 (1440) sleep value clamp down to this on seed.
// Lives here (not in the client form module): server components importing consts from a
// 'use client' module receive client-reference proxies, not values (Math.min(x, proxy) = NaN).
export const MAX_DISPLAY_MINUTES = 1439

const DAYS_PER_WEEK = 7
const MINUTES_PER_HOUR = 60

export interface DayWindow {
  readonly wake: number
  readonly sleep: number
}

interface CalendarWindowPrefs {
  readonly workingHoursStart: number
  readonly workingHoursEnd: number
  readonly dayOverrides: unknown
}

function resolveOverrides(dayOverrides: unknown): CalendarDayOverrides {
  const parsed = dayOverridesSchema.safeParse(dayOverrides ?? {})

  if (!parsed.success) {
    reportMessage('Encountered corrupt calendar dayOverrides — falling back to global hours')
    return {}
  }

  return parsed.data
}

export function resolveDayWindows(prefs: CalendarWindowPrefs | null): readonly DayWindow[] {
  if (prefs === null) {
    return Array.from({ length: DAYS_PER_WEEK }, () => ({
      wake: DEFAULT_WAKE_MINUTES,
      sleep: DEFAULT_SLEEP_MINUTES,
    }))
  }

  const { workingHoursStart, workingHoursEnd, dayOverrides } = prefs
  const overrides = resolveOverrides(dayOverrides)

  return Array.from({ length: DAYS_PER_WEEK }, (_, day) => {
    const override = overrides[String(day) as keyof CalendarDayOverrides]

    return override ?? { wake: workingHoursStart, sleep: workingHoursEnd }
  })
}

/**
 * `resolveDayWindows` in the fractional HOURS `WeekCalendarView`'s `dayWindows`
 * takes — the one conversion shared by the calendar page and its loading
 * skeleton (`null` prefs = the defaults), so both size the grid alike.
 */
export function calendarDayWindows(prefs: CalendarWindowPrefs | null): readonly DayWindow[] {
  return resolveDayWindows(prefs).map((w) => ({
    wake: w.wake / MINUTES_PER_HOUR,
    sleep: w.sleep / MINUTES_PER_HOUR,
  }))
}

export interface WindowHours {
  readonly from: number
  readonly to: number
}

/** The whole hours a grid of these windows spans: the earliest wake to the latest bedtime, rounded outward. */
export function windowHours(dayWindows: readonly DayWindow[]): WindowHours {
  return {
    from: Math.floor(Math.min(...dayWindows.map((w) => w.wake))),
    to: Math.ceil(Math.max(...dayWindows.map((w) => w.sleep))),
  }
}
