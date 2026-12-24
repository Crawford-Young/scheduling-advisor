import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { DEFAULT_TIME_ZONE, zonedWallClock } from '@/lib/series-generation'
import { stricterOf, type SharedParts, type Sharing } from '@/lib/sharing-strictness'

// Undo of a series merge, the late sessions (cybond-specs#57,
// docs/agents/series-and-habits.md): those the merged series made itself, past
// what a source had made. Undo hands their days back to the source, and one a
// person edited says here how much its day may share. Pure: no db
// or auth imports.

/** A session a source has yet to make, as its own rule and sharing would. */
export interface LateSlot extends Sharing {
  readonly startAt: Date
  readonly title: string
  readonly description: string | null
}

/** A session the merged series made, as it stands now. */
export interface MadeSession extends SharedParts {
  readonly startAt: Date | null
  readonly title: string
  readonly description: string | null
  /** Changed since it was made: only then is its sharing anyone's choice. */
  readonly edited: boolean
}

function localDay(timeZone: string | null, instant: Date): string {
  const { year, month, day } = zonedWallClock(timeZone ?? DEFAULT_TIME_ZONE, instant)
  return `${year}-${month}-${day}`
}

function blockIds(blocks: readonly Pick<DetailBlock, 'id'>[]): string {
  return blocks.map((block) => block.id).join()
}

/** Whether `row` can only be the session made for `slot`: never edited, or edited but in no way moved. */
function madeFor(row: MadeSession, slot: LateSlot): boolean {
  return (
    row.startAt?.getTime() === slot.startAt.getTime() &&
    (!row.edited ||
      (row.title === slot.title &&
        row.description === slot.description &&
        blockIds(row.details) === blockIds(slot.details)))
  )
}

/** `slot` sharing no more than any of `rows` does, or `slot` itself when it already shares no more. */
function heldToRows<T extends LateSlot>(slot: T, rows: readonly MadeSession[]): T {
  const unshared = new Set(
    rows.flatMap((row) => row.details.filter((block) => !block.shared).map((block) => block.id)),
  )
  const held = {
    visibility: rows.reduce((level, row) => stricterOf(level, row.visibility), slot.visibility),
    locationVisible: slot.locationVisible && rows.every((row) => row.locationVisible),
    descriptionVisible: slot.descriptionVisible && rows.every((row) => row.descriptionVisible),
  }
  const same =
    held.visibility === slot.visibility &&
    held.locationVisible === slot.locationVisible &&
    held.descriptionVisible === slot.descriptionVisible &&
    !slot.details.some((block) => block.shared && unshared.has(block.id))
  if (same) return slot
  return {
    ...slot,
    ...held,
    details: slot.details.map((block) =>
      unshared.has(block.id) ? { ...block, shared: false } : block,
    ),
  }
}

/**
 * The late slots, each sharing no more than the edited sessions that may have
 * been made for it. Nothing stores the slot a session was made for, so when
 * that is unsure the stricter sharing wins:
 *   - an edited session holds the slot on its own local day;
 *   - one that may have been moved (it stands on no slot, or on one it does
 *     not match by title, description and blocks) also holds every slot that
 *     no session made for it is left on, as it may have come from any of them.
 * A slot nothing holds is returned as it is, the same object.
 */
export function holdLateSlots<T extends LateSlot>(
  slots: readonly T[],
  made: readonly MadeSession[],
  timeZone: string | null,
): readonly T[] {
  const edited = made.filter((row) => row.edited)
  const moved = edited.filter((row) => !slots.some((slot) => madeFor(row, slot)))
  return slots.map((slot) => {
    const day = localDay(timeZone, slot.startAt)
    const empty = !made.some((row) => madeFor(row, slot))
    return heldToRows(
      slot,
      edited.filter(
        (row) =>
          (row.startAt !== null && localDay(timeZone, row.startAt) === day) ||
          (empty && moved.includes(row)),
      ),
    )
  })
}
