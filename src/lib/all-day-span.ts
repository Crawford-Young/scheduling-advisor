// An all-day event is stored as 00:00 to 23:59 where it was made. In another
// time zone those moments touch one day more than the event has.
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE

interface Span {
  readonly start: Date
  readonly end: Date
}

/** Local midnight `days` days from the day `date` is on. */
function midnight(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

/**
 * An all-day event as whole days here, in the runtime's own zone: as many days as
 * it has where it was made, from the midnight nearest its start. For drawing only:
 * what a form edits or a save sends stays as stored.
 */
export function allDaySpanHere(start: Date, end: Date): Span {
  const before = midnight(start, 0)
  const after = midnight(start, 1)
  const isBeforeNearer = start.getTime() - before.getTime() <= after.getTime() - start.getTime()
  const first = isBeforeNearer ? before : after
  // Rounded: a day is 23 or 25 hours long when the clocks change.
  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / MS_PER_DAY))
  return { start: first, end: new Date(midnight(first, days).getTime() - MS_PER_MINUTE) }
}
