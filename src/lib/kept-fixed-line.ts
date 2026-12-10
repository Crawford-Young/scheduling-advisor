import type { KeptCountKind } from '@/lib/schemas/series'

const ONE_KEPT_LINE = '1 fixed occurrence is kept.'
const ONE_EDIT_LINE = '1 occurrence is kept.'

/**
 * The one line a series dialog shows when a change keeps occurrences (#285).
 * "delete future" keeps those fixed on their own ("fixed"); a rule edit also
 * keeps the ones a Google link points at, so its line says only "kept" (#481).
 * Null when there is nothing to say (none kept, or `count` is not a count).
 */
export function keptFixedLine(count: number, kind: KeptCountKind = 'delete'): string | null {
  if (!Number.isInteger(count) || count < 1) return null
  if (kind === 'edit') return count === 1 ? ONE_EDIT_LINE : `${count} occurrences are kept.`
  return count === 1 ? ONE_KEPT_LINE : `${count} fixed occurrences are kept.`
}
