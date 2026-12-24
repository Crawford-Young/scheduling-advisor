import type { DetailBlock } from '@/lib/schemas/detail-blocks'

/**
 * Keys that don't say what a block holds: ids at any depth (each write names
 * its own), whether the block is shared, a checklist item's tick, which the
 * person may have changed since, and what the server records on a series'
 * session: the `edited` mark of a plan item and a block's `ownPlan`. No other
 * field of a block has one of these names.
 */
const NOT_CONTENT: ReadonlySet<string> = new Set(['id', 'shared', 'done', 'edited', 'ownPlan'])

/** The block's content as one text, keys sorted: jsonb does not keep their order. */
function contentKey(block: DetailBlock): string {
  return JSON.stringify(block, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !NOT_CONTENT.has(key))
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    )
  })
}

/**
 * The requested detail blocks an event does not hold yet, compared by content
 * and counted: two equal blocks requested with one there leaves the second.
 * They come back as given, in order. A Retry of a cut-off Cy reply adds only
 * these, so it never saves a block twice.
 */
export function missingDetails(
  existing: readonly DetailBlock[],
  requested: readonly DetailBlock[],
): DetailBlock[] {
  const unmatched = new Map<string, number>()
  for (const block of existing) {
    const key = contentKey(block)
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1)
  }
  return requested.filter((block) => {
    const key = contentKey(block)
    const left = unmatched.get(key) ?? 0
    if (left === 0) return true
    unmatched.set(key, left - 1)
    return false
  })
}
