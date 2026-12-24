/**
 * A local `YYYY-MM-DD` date as people write it: "Mon, Dec 28", with the year
 * ("Mon, Jan 4, 2027") when it is not `now`'s where the person is. The date is
 * read as a calendar day, so no time zone ever moves it.
 */
export function friendlyDay(date: string, now: Date): string {
  const day = new Date(`${date}T00:00:00Z`)
  return day.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: day.getUTCFullYear() === now.getFullYear() ? undefined : 'numeric',
    timeZone: 'UTC',
  })
}
