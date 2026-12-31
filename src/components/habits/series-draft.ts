import { byDayAndSlot } from '@/components/forms/per-day-fields'
import type { SeriesActionsRow } from '@/components/habits/use-row-actions'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { DayVariant, SeriesSlot } from '@/lib/schemas/series-variants'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import { nextSlotNumber } from '@/lib/series-slots'

// A series form kept open after its save was refused as changed: each list is
// merged entry by entry, so what the person changed goes over what is stored
// now and everything else reads as stored.

/** One list as the form opened on it, as typed, and as stored now. */
export interface ListSides<Item> {
  readonly seeded: readonly Item[]
  readonly typed: readonly Item[]
  readonly latest: readonly Item[]
}

/** The series' own blocks, which a weekday without a list of its own shows. */
export type InheritedBlocks = Pick<ListSides<DetailBlock>, 'seeded' | 'latest'>

export interface Clocks {
  readonly startMinutes: number
  readonly durationMin: number
}

export interface ClockSides {
  readonly seeded: Clocks
  readonly typed: Clocks
  readonly latest: Clocks
}

export interface MergedTimes {
  readonly times: SeriesSlot[]
  /** A new typed time's number, to the one it has now. */
  readonly renumbered: ReadonlyMap<number, number>
}

const MINUTES_PER_DAY = 24 * 60

const endOf = ({ startMinutes, durationMin }: Clocks): number => startMinutes + durationMin

/**
 * The series' own time: the start and the end are each theirs when changed,
 * else the stored one. An end that would come before the start keeps the typed
 * length, or the stored one where that would run into the next day.
 */
export function typedOverClocks({ seeded, typed, latest }: ClockSides): Clocks {
  const startMinutes =
    typed.startMinutes !== seeded.startMinutes ? typed.startMinutes : latest.startMinutes
  const end = endOf(typed) !== endOf(seeded) ? endOf(typed) : endOf(latest)
  if (end > startMinutes) return { startMinutes, durationMin: end - startMinutes }
  const sameDay = startMinutes + typed.durationMin <= MINUTES_PER_DAY
  return { startMinutes, durationMin: sameDay ? typed.durationMin : latest.durationMin }
}

function sortedKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a, sortedKeys) === JSON.stringify(b, sortedKeys)
}

/** Entry by entry: typed where the person changed it, stored elsewhere. */
function typedOver<Item>(
  { seeded, typed, latest }: ListSides<Item>,
  keyOf: (item: Item) => string,
  changed: (mine: Item, before: Item | undefined, stored: Item | undefined) => Item = (mine) =>
    mine,
): Item[] {
  const find = (list: readonly Item[], key: string): Item | undefined =>
    list.find((item) => keyOf(item) === key)
  const keys = new Set([...typed, ...latest, ...seeded].map(keyOf))
  return [...keys].flatMap((key) => {
    const mine = find(typed, key)
    const before = find(seeded, key)
    const stored = find(latest, key)
    if (sameValue(mine, before)) return stored === undefined ? [] : [stored]
    return mine === undefined ? [] : [changed(mine, before, stored)]
  })
}

/**
 * A block the person changed is theirs, except its Shared flag while they left
 * that alone: then it is the stored one, and off for a block removed since.
 */
function keepingShared(
  mine: DetailBlock,
  before: DetailBlock | undefined,
  stored: DetailBlock | undefined,
): DetailBlock {
  if (before === undefined || mine.shared !== before.shared) return mine
  return { ...mine, shared: stored?.shared === true }
}

export function typedOverBlocks(sides: ListSides<DetailBlock>): DetailBlock[] {
  return typedOver(sides, ({ id }) => id, keepingShared)
}

/**
 * The extra times, in number order. A new typed one whose number was given to
 * another time elsewhere takes the next, so neither replaces the other.
 */
export function typedOverTimes(sides: ListSides<SeriesSlot>): MergedTimes {
  const numbers = (list: readonly SeriesSlot[]): number[] => list.map(({ slot }) => slot)
  const taken = [...numbers(sides.seeded), ...numbers(sides.latest)]
  const renumbered = new Map<number, number>()
  const typed = sides.typed.map((time) => {
    if (numbers(sides.seeded).includes(time.slot) || !numbers(sides.latest).includes(time.slot)) {
      return time
    }
    const slot = nextSlotNumber([...taken, ...numbers(sides.typed), ...renumbered.values()])
    renumbered.set(time.slot, slot)
    return { ...time, slot }
  })
  const times = typedOver({ ...sides, typed }, ({ slot }) => String(slot))
  return { times: times.sort((a, b) => a.slot - b.slot), renumbered }
}

/**
 * "Per day", one weekday and time of it at a time. A day's own blocks keep
 * their stored Shared flags as the series' do.
 */
export function typedOverVariants(
  sides: ListSides<DayVariant>,
  renumbered: ReadonlyMap<number, number>,
  inherited: InheritedBlocks,
): DayVariant[] {
  const typed = sides.typed.map((variant) => {
    const slot = variant.slot === undefined ? undefined : renumbered.get(variant.slot)
    return slot === undefined ? variant : { ...variant, slot }
  })
  const merged = typedOver(
    { ...sides, typed },
    ({ weekday, slot }) => `${String(weekday)}:${String(slot ?? BASE_SLOT)}`,
    (mine, before, stored) => {
      if (mine.details === undefined) return mine
      const seeded = before?.details ?? inherited.seeded
      const latest = stored?.details ?? inherited.latest
      const kept = mine.details.map((block) =>
        keepingShared(
          block,
          seeded.find(({ id }) => id === block.id),
          latest.find(({ id }) => id === block.id),
        ),
      )
      return { ...mine, details: kept }
    },
  )
  return merged.sort(byDayAndSlot)
}

/** A Repeat pattern the person changed, as the save sends it: whole. */
export interface TypedRepeat {
  readonly freq: SeriesActionsRow['freq']
  readonly weekdays?: readonly number[]
  readonly dayOfMonth?: number
  readonly nthOrdinal?: number | null
  readonly nthWeekday?: number
  readonly month?: number
}

/** What the person changed in the series form; a part absent was left alone. */
export interface TypedSeries {
  readonly fields: Partial<SeriesActionsRow>
  readonly repeat?: TypedRepeat | null
  readonly clocks?: Clocks | null
  /** Null takes the end date away. */
  readonly until?: Date | null
  readonly details?: readonly DetailBlock[]
  readonly slots?: readonly SeriesSlot[]
  readonly dayVariants?: readonly DayVariant[]
}

export interface SeriesSides {
  /** The row the form opened on. */
  readonly seeded: SeriesActionsRow
  readonly latest: SeriesActionsRow
  readonly typed: TypedSeries
}

function ruleOf(repeat: TypedRepeat): Partial<SeriesActionsRow> {
  return {
    freq: repeat.freq,
    weekdays: repeat.weekdays ?? null,
    dayOfMonth: repeat.dayOfMonth ?? null,
    nthOrdinal: repeat.nthOrdinal ?? null,
    nthWeekday: repeat.nthWeekday ?? null,
    month: repeat.month ?? null,
  }
}

/** The latest row with what the person changed put over it. */
export function typedOverSeries({ seeded, latest, typed }: SeriesSides): SeriesActionsRow {
  const { fields, repeat, clocks, until, details, slots, dayVariants } = typed
  const times =
    slots === undefined
      ? { times: latest.slots, renumbered: new Map<number, number>() }
      : typedOverTimes({ seeded: seeded.slots, typed: slots, latest: latest.slots })
  const blocks = { seeded: seeded.details, latest: latest.details }
  return {
    ...latest,
    ...fields,
    ...(repeat ? ruleOf(repeat) : {}),
    ...(clocks ? typedOverClocks({ seeded, typed: clocks, latest }) : {}),
    ...(until === undefined ? {} : { until: until?.toISOString() ?? null }),
    details:
      details === undefined ? latest.details : typedOverBlocks({ ...blocks, typed: details }),
    slots: times.times,
    dayVariants:
      dayVariants === undefined
        ? latest.dayVariants
        : typedOverVariants(
            { seeded: seeded.dayVariants, typed: dayVariants, latest: latest.dayVariants },
            times.renumbered,
            blocks,
          ),
  }
}
