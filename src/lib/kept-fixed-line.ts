const ONE_KEPT_LINE = '1 occurrence is kept.'

/**
 * The one line a series dialog shows when a change keeps occurrences (#285).
 * It says only "kept", not why: "delete future" spares the ones fixed on their
 * own and the ones a check-in names (#795), a rule edit also the ones a Google
 * link points at (#481). Null when there is nothing to say (none kept, or
 * `count` is not a count).
 */
export function keptFixedLine(count: number): string | null {
  if (!Number.isInteger(count) || count < 1) return null
  return count === 1 ? ONE_KEPT_LINE : `${count} occurrences are kept.`
}
