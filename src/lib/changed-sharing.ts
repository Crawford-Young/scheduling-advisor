// What an edit form sends of its sharing: the level and the two Shared switches,
// each only when the person changed it in that form. Pure and client-safe.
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
