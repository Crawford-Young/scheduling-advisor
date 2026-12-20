import { lastMinuteOfDay } from '@/lib/last-minute-of-day'

// Pure and client-safe (local Date getters only): shared by the event form and the
// chat proposal card, so an `until` built in either reads the same day's end.
const MONTH_OFFSET = 1
const LAST_MINUTE_REMAINDER_MS = 59_999

/**
 * The last instant of the local day named by a `'YYYY-MM-DD'` string, for a
 * series `until` (never `new Date(dateStr)`, which parses UTC midnight). It is
 * `lastMinuteOfDay` plus the minute's remaining 59.999 s, so a spring-forward
 * gap that ends the day (Nuuk, Scoresbysund: 23:00 -> 00:00) stays on its own
 * day instead of admitting Sunday 00:00-00:59 slots.
 */
export function localEndOfDay(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number)
  const lastMinute = lastMinuteOfDay(new Date(year!, month! - MONTH_OFFSET, day!))
  return new Date(lastMinute.getTime() + LAST_MINUTE_REMAINDER_MS)
}
