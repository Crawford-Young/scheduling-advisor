const ONE_KEPT_LINE = '1 fixed occurrence is kept.'

/**
 * The one line a series dialog shows when a rule change or a "delete future"
 * keeps occurrences the person fixed on their own (#285); null when there is
 * nothing to say (none kept, or `count` is not a count).
 */
export function keptFixedLine(count: number): string | null {
  if (!Number.isInteger(count) || count < 1) return null
  return count === 1 ? ONE_KEPT_LINE : `${count} fixed occurrences are kept.`
}
