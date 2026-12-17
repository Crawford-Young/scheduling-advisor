// The last minute of a local day, for the places that store a day's end as
// 23:59 (the default slot's cut end, an all-day event's end). Browser-side:
// reads local Date getters, per the local-wall-clock invariant.

const LAST_HOUR = 23
const LAST_MINUTE = 59
const MS_PER_MINUTE = 60_000

/**
 * Local 23:59 of `day`'s date, or its last minute that exists. A spring-forward
 * gap that ends the day (Nuuk: 23:00 -> 00:00) skips 23:59, and `Date` resolves
 * it past midnight; that is moved back by the gap's length so the end stays on
 * the same day.
 */
export function lastMinuteOfDay(day: Date): Date {
  const end = new Date(day.getTime())
  end.setHours(LAST_HOUR, LAST_MINUTE, 0, 0)
  if (end.getDate() !== day.getDate()) {
    const gapMinutes = day.getTimezoneOffset() - end.getTimezoneOffset()
    end.setTime(end.getTime() - gapMinutes * MS_PER_MINUTE)
  }
  return end
}
