import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { DEFAULT_TIME_ZONE, localWeekday, zonedWallClock } from '@/lib/series-generation'
import {
  loosensSharing,
  noLooserThan,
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
  /** Shares less than the merged series does at its time of its weekday (`markEdited`). */
  readonly stricter: boolean
  /** What the moved sessions it was made beside share (`movedBefore`), and so the most it does. */
  readonly madeBeside: readonly SharedParts[]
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

/** Where a session stands, and where it began before a person first moved it. */
export interface StandingSession {
  readonly startAt: Date | null
  readonly movedFromAt: Date | null
  readonly createdAt: Date
  /** Its last change of any kind, a move among them. */
  readonly updatedAt: Date
  /** Changed by nothing but moves, for all it shows (`withOnlyMoved`). */
  readonly onlyMoved: boolean
}

/** A session as `withOnlyMoved` compares it. */
export interface ShapedSession extends SharedParts {
  readonly startAt: Date | null
  readonly endAt: Date | null
  /** The number of its time of the day, which it keeps wherever it is moved. */
  readonly seriesSlot: number
  readonly title: string
  readonly description: string | null
  readonly location: string | null
  readonly status: string
  readonly checkedIn: boolean
  readonly fixed: boolean
  readonly edited: boolean
}

/** Whether a moved session stood on a start before the day's own was made there. */
export type MovedFirst = 'yes' | 'unsure'

/** Whether a session stands on the day it was made for. */
function isOwn({ startAt, movedFromAt }: StandingSession): boolean {
  return movedFromAt === null || movedFromAt.getTime() === startAt?.getTime()
}

/** What a session of a series shows but for where it stands. */
function shapeOf(row: ShapedSession): string {
  const length = Number(row.endAt) - Number(row.startAt)
  const { seriesSlot, title, description, location } = row
  const { visibility, locationVisible, descriptionVisible, details } = row
  const shares = [visibility, locationVisible, descriptionVisible, details]
  return JSON.stringify([seriesSlot, title, description, location, length, shares])
}

/**
 * `sessions`, each marked `onlyMoved` when it is still to come, not Fixed, and
 * like an unedited one of its time of the day but for where it stands.
 */
export function withOnlyMoved<T extends ShapedSession>(
  sessions: readonly T[],
): readonly (T & Pick<StandingSession, 'onlyMoved'>)[] {
  const asMade = new Set(sessions.filter((row) => !row.edited).map(shapeOf))
  return sessions.map((row) => ({
    ...row,
    onlyMoved: row.status === 'pending' && !row.checkedIn && !row.fixed && asMade.has(shapeOf(row)),
  }))
}

/** Those of `sessions` moved from another day to where `row` starts, and not changed since it was made. */
export function movedBefore<T extends StandingSession>(
  sessions: readonly T[],
  row: StandingSession,
): readonly T[] {
  return sessions.filter(
    (each) =>
      !isOwn(each) &&
      each.startAt?.getTime() === row.startAt?.getTime() &&
      each.updatedAt <= row.createdAt,
  )
}

/**
 * The starts (epoch ms) where one of `sessions` moved from another day stands
 * beside one of the day's own. The moved one came first when it has not changed
 * since the other was made. One changed later may have been moved then, or have
 * stood there already: 'unsure'. One changed by more than moves counts as first,
 * its last change being no sign of when it was moved.
 */
export function startsBesideMoved(
  sessions: readonly StandingSession[],
): ReadonlyMap<number, MovedFirst> {
  const standing = Map.groupBy(sessions, ({ startAt }) => startAt?.getTime())
  return new Map(
    [...standing].flatMap(([start, rows]) => {
      const own = rows.filter(isOwn)
      const moved = rows.filter((row) => !isOwn(row))
      if (start === undefined || own.length === 0 || moved.length === 0) return []
      const first =
        moved.some((row) => !row.onlyMoved) || own.some((row) => movedBefore(moved, row).length > 0)
      return [[start, first ? 'yes' : 'unsure'] as const]
    }),
  )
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
 * of its weekday marked `stricter`, and counted as edited too. The merged series
 * makes one stricter than itself only beside a moved one (`madeBeside`), and no
 * stricter than that; else a person did: a change of its rule makes its sessions
 * again, with their stamps new and their sharing kept.
 */
export function markEdited(
  made: readonly MadeSession[],
  merged: MergedSharing,
): readonly MadeSession[] {
  return made.map((row) => {
    // Without a time it has no weekday to be compared on.
    if (row.startAt === null) return { ...row, stricter: row.edited }
    const { weekday } = localDate(merged.timeZone, row.startAt)
    const variant = variantAt(merged.dayVariants, weekday, row.seriesSlot)
    const own: SharedParts = { ...merged, details: variant?.details ?? merged.details }
    const stricter = loosensSharing(
      row,
      row.edited ? own : row.madeBeside.reduce(noLooserThan, own),
    )
    return { ...row, edited: row.edited || stricter, stricter }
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
  return { slot: rows.reduce(noLooserThan, slot), held: rows.length > 0 }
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
 *     its slot would have it, has none of them moved;
 *   - a slot at whose start a moved session stood before the day's own was
 *     made beside it (`besideMoved`, `startsBesideMoved`) is open too, whoever
 *     edited either, and none then counts as unmoved;
 *   - where that is unsure, a slot this would open is held to the edited ones on
 *     its own day and to every one stricter than the merged series: any other
 *     shares only what that series made it with.
 * A slot says it is held even where that changes nothing it shares: its series
 * may be a merged one no looser than the edit, and the sources of that one,
 * when it is undone in turn, may be looser. The slots come back time by time.
 */
export function holdLateSlots<T extends LateSlot>(
  slots: readonly T[],
  made: readonly MadeSession[],
  timeZone: string | null,
  numberOf: (slot: T) => number,
  besideMoved: ReadonlyMap<number, MovedFirst>,
): readonly HeldSlot<T>[] {
  return [...new Set(slots.map(numberOf))].flatMap((number) =>
    holdOneTime(
      slots.filter((slot) => numberOf(slot) === number),
      made.filter((row) => row.seriesSlot === number),
      besideMoved,
      timeZone,
    ),
  )
}

/** The slots among `open` that any of `edited` may have come from: none once each stands on its own. */
function unaccounted<T extends LateSlot>(
  open: readonly T[],
  edited: readonly MadeSession[],
  shared: boolean,
): ReadonlySet<T> {
  const unmoved =
    !shared &&
    open.length === edited.length &&
    open.every((slot) => edited.some((row) => standsAs(row, slot)))
  return new Set(unmoved ? [] : open)
}

/** `holdLateSlots` for the slots and sessions of one time of the day. */
function holdOneTime<T extends LateSlot>(
  slots: readonly T[],
  made: readonly MadeSession[],
  besideMoved: ReadonlyMap<number, MovedFirst>,
  timeZone: string | null,
): readonly HeldSlot<T>[] {
  const edited = made.filter((row) => row.edited)
  const untouched = new Set(made.flatMap((row) => (row.edited ? [] : row.startAt?.getTime())))
  const firstAt = (slot: T): MovedFirst | undefined => besideMoved.get(slot.startAt.getTime())
  const openWith = (...first: readonly MovedFirst[]): ReadonlySet<T> => {
    const counts = (slot: T): boolean => first.some((each) => each === firstAt(slot))
    const open = slots.filter((slot) => !untouched.has(slot.startAt.getTime()) || counts(slot))
    return unaccounted(open, edited, open.some(counts))
  }
  const open = openWith('yes')
  const maybe = openWith('yes', 'unsure')
  return slots.map((slot) => {
    if (open.has(slot)) return heldToRows(slot, edited)
    const day = localDate(timeZone, slot.startAt).key
    const sameDay = (row: MadeSession): boolean =>
      row.startAt !== null && localDate(timeZone, row.startAt).key === day
    return heldToRows(
      slot,
      edited.filter((row) => sameDay(row) || (row.stricter && maybe.has(slot))),
    )
  })
}
