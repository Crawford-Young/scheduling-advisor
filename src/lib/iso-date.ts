// Pure, zone-free day math on `YYYY-MM-DD` calendar dates: each date is read as
// UTC midnight, so a DST change never makes a day 23 or 25 hours long.

/** Milliseconds in one calendar day. */
export const MS_PER_DAY = 86_400_000
/** Days in one week, for moving a date by whole weeks. */
export const DAYS_PER_WEEK = 7
/** Characters in a `YYYY-MM-DD` date, the prefix of an ISO timestamp. */
export const ISO_DATE_LENGTH = 10

function utcMs(date: string): number {
  return Date.parse(`${date}T00:00:00Z`)
}

/** `date` moved by `days` calendar days (earlier when negative). */
export function addDays(date: string, days: number): string {
  return new Date(utcMs(date) + days * MS_PER_DAY).toISOString().slice(0, ISO_DATE_LENGTH)
}

/** Calendar days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((utcMs(to) - utcMs(from)) / MS_PER_DAY)
}
