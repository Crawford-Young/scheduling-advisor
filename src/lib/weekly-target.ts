import type { SeriesFreq } from '@/lib/schemas/series'

const DAILY_SESSIONS_PER_WEEK = 7
/** A weekly rule on no listed day, or a monthly or yearly one, schedules one a week. */
const SINGLE_SESSION_PER_WEEK = 1

/**
 * Sessions per week the chosen rule schedules — the default weekly target until
 * the user types one. Same rule as migration 0028's per-series split. The series
 * dialog shows it for a series stored with no target, and the series save
 * compares a submitted target with it (#944).
 */
export function sessionsPerWeek(freq: SeriesFreq | 'none', weekdays: readonly number[]): number {
  if (freq === 'daily') return DAILY_SESSIONS_PER_WEEK
  if (freq === 'weekly') return Math.max(SINGLE_SESSION_PER_WEEK, weekdays.length)
  return SINGLE_SESSION_PER_WEEK
}
