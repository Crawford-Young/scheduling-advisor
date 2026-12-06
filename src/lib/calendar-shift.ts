// Whole-day shifts on the LOCAL wall clock (the library's convention, see the
// local-wall-clock invariant in docs/agents/calendar.md): 09:00 stays 09:00
// across a DST change. Client-side only; the server's zone is UTC.

const MS_PER_DAY = 86_400_000

/** The instant `days` local calendar days from `iso`, same local time, as ISO. */
export function shiftLocalDays(iso: string, days: number): string {
  const date = new Date(iso)
  date.setDate(date.getDate() + days)
  return date.toISOString()
}

/** Local calendar days from `from` to `to` (negative when `to` is earlier). */
export function localDayDiff(from: Date, to: Date): number {
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())
  const b = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate())
  return Math.round((b - a) / MS_PER_DAY)
}
