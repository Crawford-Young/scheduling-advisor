// What an edit form sends of its sharing: the level, the two Shared switches and
// each detail block's Shared, each only when the person changed it in that form.
// Pure and client-safe.
import { detailsBase } from '@/lib/details-merge'
import type { DetailBlock, DetailsBase } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'

/** The sharing an edit form opened with. */
export interface SharingSeed {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
}

/** The three sharing fields of a row, as a form opening on it takes them. */
export function sharingSeed({
  visibility,
  locationVisible,
  descriptionVisible,
}: SharingSeed): SharingSeed {
  return { visibility, locationVisible, descriptionVisible }
}

/**
 * The sharing a save sends. Compared with what the form opened with, never with
 * the row as it stands now: that one can be refreshed under the open form, and
 * a field left alone would then read as a change and undo what was saved
 * elsewhere. An absent key leaves the stored value.
 */
export function changedSharing(
  { visibility, locationVisible, descriptionVisible }: Partial<SharingSeed>,
  seeded: SharingSeed,
): Partial<SharingSeed> {
  return {
    ...(visibility !== undefined && visibility !== seeded.visibility ? { visibility } : {}),
    ...(locationVisible !== undefined && locationVisible !== seeded.locationVisible
      ? { locationVisible }
      : {}),
    ...(descriptionVisible !== undefined && descriptionVisible !== seeded.descriptionVisible
      ? { descriptionVisible }
      : {}),
  }
}

/**
 * "Keep private" in the event dialog: the level is sent though it did not
 * change, so the save records it as the person's choice.
 */
export function keptPrivate({
  keepPrivate,
}: {
  readonly keepPrivate?: boolean
}): Partial<SharingSeed> {
  return keepPrivate === true ? { visibility: 'private' } : {}
}

/** What a save sends of its detail blocks. */
export interface ChangedDetails {
  readonly details?: DetailBlock[]
  readonly detailsSharedChanged?: string[]
  readonly detailsBase?: DetailsBase
}

/**
 * The ids in `blocks` whose Shared is not what the form `opened` with. A block
 * it did not open with is a new one, whose flag the server takes as sent.
 */
export function sharedChanges(
  blocks: readonly DetailBlock[],
  opened: readonly DetailBlock[],
): string[] {
  const before = new Map(opened.map((block) => [block.id, isShared(block)]))
  return blocks
    .filter((block) => before.has(block.id) && before.get(block.id) !== isShared(block))
    .map(({ id }) => id)
}

/**
 * The list a form emitted (it does only when the list changed), always with
 * what the person did to it (`detailsBase`, and the blocks whose Shared they
 * changed): a new text sends the whole list, and what was left alone in it may
 * have been changed elsewhere since.
 */
export function changedDetails(
  details: readonly DetailBlock[] | undefined,
  opened: readonly DetailBlock[],
): ChangedDetails {
  if (details === undefined) return {}
  return {
    details: [...details],
    detailsSharedChanged: sharedChanges(details, opened),
    detailsBase: detailsBase(details, opened),
  }
}

/**
 * `sent` with the stored Shared on every stored block the save does not name in
 * `changedIds`. A block that is not stored takes the flag sent, and one missing
 * from `sent` stays removed. A save that names nothing at all (`undefined`: no
 * form sent it) writes the list as sent.
 */
export function keepStoredShared(
  sent: DetailBlock[],
  stored: readonly DetailBlock[],
  changedIds: readonly string[] | undefined,
): DetailBlock[] {
  if (changedIds === undefined) return sent
  const kept = new Map(
    stored
      .filter(({ id }) => !changedIds.includes(id))
      .map((block) => [block.id, isShared(block)] as const),
  )
  return sent.map((block) => ({ ...block, shared: kept.get(block.id) ?? block.shared }))
}

// A block stored before the flag existed has no key and is not shared.
function isShared(block: DetailBlock): boolean {
  return block.shared === true
}
