import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { DEFAULT_TIME_ZONE, localWeekday, zonedWallClock } from '@/lib/series-generation'
import {
  loosensSharing,
  stricterOf,
  type SharedParts,
  type Sharing,
} from '@/lib/sharing-strictness'
import { variantAt } from '@/lib/series-slots'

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
  /** The number of the time of the day it was made for, on the merged series (cybond-specs#58). */
  readonly seriesSlot: number
  readonly title: string
  readonly description: string | null
  /** Changed since it was made (`markEdited`): only then is its sharing anyone's choice. */
  readonly edited: boolean
}

/** A slot with the sharing it comes back with, and whether an edited session decided on it. */
export interface HeldSlot<T extends LateSlot> {
  readonly slot: T
  readonly held: boolean
}

/** What the merged series shares, one time of a weekday's own blocks in place of its own. */
export interface MergedSharing extends SharedParts {
  readonly timeZone: string | null
  readonly dayVariants: readonly {
    readonly weekday: number
    /** The time it is for; none is the series' own (cybond-specs#58). */
    readonly slot?: number
    readonly details?: SharedParts['details']
  }[]
}

interface LocalDate {
  readonly key: string
  readonly weekday: number
}

function localDate(timeZone: string | null, instant: Date): LocalDate {
  const { year, month, day } = zonedWallClock(timeZone ?? DEFAULT_TIME_ZONE, instant)
  return { key: `${year}-${month}-${day}`, weekday: localWeekday(year, month, day) }
}

/**
 * `made`, with every session that shares less than `merged` does at its time
 * of its weekday counted as edited too. The merged series never makes one stricter
 * than itself, so a person did: a change of its rule makes its sessions again,
 * with their stamps new and their sharing kept.
 */
export function markEdited(
  made: readonly MadeSession[],
  merged: MergedSharing,
): readonly MadeSession[] {
  return made.map((row) => {
    if (row.edited || row.startAt === null) return row
    const { weekday } = localDate(merged.timeZone, row.startAt)
    const variant = variantAt(merged.dayVariants, weekday, row.seriesSlot)
    const own = { ...merged, details: variant?.details ?? merged.details }
    return { ...row, edited: loosensSharing(row, own) }
  })
}

function blockIds(blocks: readonly Pick<DetailBlock, 'id'>[]): string {
  return blocks.map((block) => block.id).join()
}

/** Whether `row` stands on `slot` with its title, description and blocks. */
function standsAs(row: MadeSession, slot: LateSlot): boolean {
  return (
    row.startAt?.getTime() === slot.startAt.getTime() &&
    row.title === slot.title &&
    row.description === slot.description &&
    blockIds(row.details) === blockIds(slot.details)
  )
}

/** `slot` sharing no more than any of `rows` does. */
function heldToRows<T extends LateSlot>(slot: T, rows: readonly MadeSession[]): HeldSlot<T> {
  if (rows.length === 0) return { slot, held: false }
  const unshared = new Set(
    rows.flatMap((row) => row.details.filter((block) => !block.shared).map((block) => block.id)),
  )
  return {
    slot: {
      ...slot,
      visibility: rows.reduce((level, row) => stricterOf(level, row.visibility), slot.visibility),
      locationVisible: slot.locationVisible && rows.every((row) => row.locationVisible),
      descriptionVisible: slot.descriptionVisible && rows.every((row) => row.descriptionVisible),
      details: slot.details.map((block) =>
        unshared.has(block.id) ? { ...block, shared: false } : block,
      ),
    },
    held: true,
  }
}

/**
 * The late slots, each sharing no more than the edited sessions that may have
 * been made for it. A session keeps the number of its time of the day wherever
 * it is moved, so it was made for a slot of that time (`numberOf`, a slot's
 * number on the merged series) and holds no other: a weekday's other times keep
 * their own sharing (cybond-specs#58). Nothing stores the day a session was
 * made for, so within one time, where that is unsure the stricter sharing wins:
 *   - an edited session holds every slot on its own local day;
 *   - a slot no unedited session stands on is open: any edited one may have
 *     come from it, whatever slot it stands on now, so all of them hold it.
 *     Only when the edited sessions fill the open slots one to one, each as
 *     its slot would have it, has none of them moved.
 * A slot says it is held even where that changes nothing it shares: its series
 * may be a merged one no looser than the edit, and the sources of that one,
 * when it is undone in turn, may be looser. The slots come back time by time.
 */
export function holdLateSlots<T extends LateSlot>(
  slots: readonly T[],
  made: readonly MadeSession[],
  timeZone: string | null,
  numberOf: (slot: T) => number,
): readonly HeldSlot<T>[] {
  return [...new Set(slots.map(numberOf))].flatMap((number) =>
    holdOneTime(
      slots.filter((slot) => numberOf(slot) === number),
      made.filter((row) => row.seriesSlot === number),
      timeZone,
    ),
  )
}

/** `holdLateSlots` for the slots and sessions of one time of the day. */
function holdOneTime<T extends LateSlot>(
  slots: readonly T[],
  made: readonly MadeSession[],
  timeZone: string | null,
): readonly HeldSlot<T>[] {
  const edited = made.filter((row) => row.edited)
  const untouched = new Set(made.flatMap((row) => (row.edited ? [] : row.startAt?.getTime())))
  const open = slots.filter((slot) => !untouched.has(slot.startAt.getTime()))
  const unmoved =
    open.length === edited.length && open.every((slot) => edited.some((row) => standsAs(row, slot)))
  return slots.map((slot) => {
    if (!unmoved && open.includes(slot)) return heldToRows(slot, edited)
    const day = localDate(timeZone, slot.startAt).key
    return heldToRows(
      slot,
      edited.filter((row) => row.startAt !== null && localDate(timeZone, row.startAt).key === day),
    )
  })
}
