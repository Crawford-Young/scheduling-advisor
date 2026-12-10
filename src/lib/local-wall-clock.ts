const MS_PER_MINUTE = 60_000

// The local calendar and time of an instant, read as if it were UTC — a pure
// wall-clock number with no offset in it.
function localWallClockAsUtcMs(iso: string): number {
  const d = new Date(iso)
  return Date.UTC(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
    d.getMilliseconds(),
  )
}

/**
 * Minutes between two real UTC instants as read on the LOCAL clock (#294,
 * #393): a series stores its slot's wall-clock length, so 01:00–02:00 on a
 * fall-back night is 60 minutes, not the 120 real ones, and 01:00–03:00 across
 * a spring-forward is 120, not 60. Browser-side only: it reads local getters.
 */
export function localWallClockMinutes(startIso: string, endIso: string): number {
  return (localWallClockAsUtcMs(endIso) - localWallClockAsUtcMs(startIso)) / MS_PER_MINUTE
}
