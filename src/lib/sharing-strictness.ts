import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'

// How strict an event's or a series' sharing is, and what a save made
// stricter. Pure: no db or auth imports, so any module can use it.

/** Loosest first: a level's place is its strictness. */
export const LOOSEST_FIRST: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

/** Whether an event at `level` shows another person any of its details. */
export function showsDetails(level: Visibility): boolean {
  return level === 'public' || level === 'friends'
}

/** What a series or an event shares, its blocks by id without their content. */
export interface SharedParts {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly details: readonly Pick<DetailBlock, 'id' | 'shared'>[]
}

/** What decides how much of an event another person sees. */
export interface Sharing extends SharedParts {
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

/**
 * `planned`, holding what a person made stricter on `row` by hand: a level
 * stricter than the series' own `before` the save, a share off where the series
 * had it on, or a block unshared where the series did not have it unshared (one
 * it does not have, or whose list there cannot be read, included). A row at the
 * series' old sharing, or looser, takes the plan's. Blocks are matched by id,
 * and their text, order and number are the plan's.
 */
export function keepHandCuts<T extends Sharing>(row: SharedParts, before: Sharing, planned: T): T {
  const wasUnshared = new Set(before.details.filter((block) => !block.shared).map(({ id }) => id))
  const offByHand = new Set(
    row.details.filter((block) => !block.shared && !wasUnshared.has(block.id)).map(({ id }) => id),
  )
  return {
    ...planned,
    visibility: isStricter(row.visibility, before.visibility)
      ? stricterOf(row.visibility, planned.visibility)
      : planned.visibility,
    locationVisible: planned.locationVisible && (row.locationVisible || !before.locationVisible),
    descriptionVisible:
      planned.descriptionVisible && (row.descriptionVisible || !before.descriptionVisible),
    details: planned.details.map((block) =>
      offByHand.has(block.id) ? { ...block, shared: false } : block,
    ),
  }
}

/** The parts a change shares more, each with its new value. */
export interface OpenedParts {
  readonly visibility?: Visibility
  readonly locationVisible?: true
  readonly descriptionVisible?: true
  readonly sharedBlockIds?: readonly string[]
}

/** A change to sharing, as a form or a save sends it. */
interface SharingChange extends Partial<SharedParts> {
  readonly detailsSharedChanged?: readonly string[]
}

/** `planned`, sharing no part that `standing` does not. Blocks are matched by id. */
export function noLooserThan<T extends SharedParts>(planned: T, standing: SharedParts): T {
  const unshared = new Set(standing.details.filter((block) => !block.shared).map(({ id }) => id))
  return {
    ...planned,
    visibility: stricterOf(planned.visibility, standing.visibility),
    locationVisible: planned.locationVisible && standing.locationVisible,
    descriptionVisible: planned.descriptionVisible && standing.descriptionVisible,
    details: planned.details.map((block) =>
      unshared.has(block.id) ? { ...block, shared: false } : block,
    ),
  }
}

/** What the sessions standing at one start share, by the start in epoch milliseconds. */
export type SharedByStart = ReadonlyMap<number, readonly SharedParts[]>

/** A session about to be written, as `heldBeside` reads and marks it. */
interface PlannedRow {
  readonly startAt?: Date | null
  readonly madeBesideMoved?: boolean | null
}

/**
 * `rows`, each sharing no more than the sessions of `beside` that stand at its
 * very start, and marked as made there after them (`madeBesideMoved`).
 */
export function heldBeside<Row extends PlannedRow>(
  rows: readonly Row[],
  beside: SharedByStart = new Map(),
): Row[] {
  if (beside.size === 0) return [...rows]
  return rows.map((row) => {
    // Non-null and complete: a planned row always has its start and its sharing.
    const standing = beside.get(row.startAt!.getTime())
    if (standing === undefined) return row
    return standing.reduce<Row>((held, each) => noLooserThan(held as Row & Sharing, each), {
      ...row,
      madeBesideMoved: true,
    })
  })
}

/**
 * What `change` shares more than `before` did, or null for nothing. A block only
 * one of the two has is not opened: there is nothing to compare it with. A
 * change that names its changed blocks (`detailsSharedChanged`) leaves the
 * others' flags.
 */
export function openedParts(before: SharedParts, change: SharingChange): OpenedParts | null {
  const { detailsSharedChanged: changed, visibility } = change
  const unshared = new Set(
    before.details
      .filter((block) => !block.shared && (changed === undefined || changed.includes(block.id)))
      .map(({ id }) => id),
  )
  const sharedBlockIds = (change.details ?? [])
    .filter((block) => block.shared && unshared.has(block.id))
    .map(({ id }) => id)
  const opened: OpenedParts = {
    ...(visibility !== undefined && isStricter(before.visibility, visibility)
      ? { visibility }
      : {}),
    ...(change.locationVisible === true && !before.locationVisible
      ? { locationVisible: true }
      : {}),
    ...(change.descriptionVisible === true && !before.descriptionVisible
      ? { descriptionVisible: true }
      : {}),
    ...(sharedBlockIds.length > 0 ? { sharedBlockIds } : {}),
  }
  return Object.keys(opened).length > 0 ? opened : null
}

/** Whether `change` shares any part more than `before` did (`openedParts`). */
export function loosensSharing(before: SharedParts, change: SharingChange): boolean {
  return openedParts(before, change) !== null
}
