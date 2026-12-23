import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'

// How strict an event's or a series' sharing is, and what a save made
// stricter. Pure: no db or auth imports, so any module can use it.

/** Loosest first: a level's place is its strictness. */
const LOOSEST_FIRST: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

/** What decides how much of an event another person sees. */
export interface Sharing {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly details: readonly DetailBlock[]
}

/** What a save made stricter: the new level (null when it is not), and each share it switched off. */
export interface SharingCut {
  readonly visibility: Visibility | null
  readonly locationOff: boolean
  readonly descriptionOff: boolean
  readonly blockIds: readonly string[]
}

export function isStricter(a: Visibility, b: Visibility): boolean {
  return LOOSEST_FIRST.indexOf(a) > LOOSEST_FIRST.indexOf(b)
}

export function stricterOf(a: Visibility, b: Visibility): Visibility {
  return isStricter(a, b) ? a : b
}

/**
 * What `after` shares less than `before`, or null when nothing got stricter.
 * Blocks are matched by id, and one that `after` no longer has is no share
 * switched off: it was removed, not unshared.
 */
export function sharingCut(before: Sharing, after: Sharing): SharingCut | null {
  const unshared = new Set(after.details.filter((block) => !block.shared).map((block) => block.id))
  const cut: SharingCut = {
    visibility: isStricter(after.visibility, before.visibility) ? after.visibility : null,
    locationOff: before.locationVisible && !after.locationVisible,
    descriptionOff: before.descriptionVisible && !after.descriptionVisible,
    blockIds: before.details
      .filter((block) => block.shared && unshared.has(block.id))
      .map((block) => block.id),
  }
  const stricter =
    cut.visibility !== null || cut.locationOff || cut.descriptionOff || cut.blockIds.length > 0
  return stricter ? cut : null
}
