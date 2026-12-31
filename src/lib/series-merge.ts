// Merging series (cybond-specs#57, slice 2): the pure plan. Pure and
// client-safe: no server import. The core (src/server/core/series-merge.ts)
// reads the sources, asks here what refuses the merge and what the merged
// series is, writes it, and on Undo asks here where each of the merged
// series' events goes back to. Model: docs/agents/series-and-habits.md.
import type { eventSeries } from '@/db/schema'
import {
  BASE_SLOT,
  MAX_SERIES_SLOTS,
  type DayVariant,
  type SeriesSlot,
} from '@/lib/schemas/series-variants'
import type { Visibility } from '@/lib/schemas/visibility'
import { MAX_WEEKLY_TARGET } from '@/lib/schemas/tracking'
import {
  DEFAULT_TIME_ZONE,
  localWeekday,
  nextGeneratedThrough,
  resolveGenerationWindow,
  zonedWallClock,
} from '@/lib/series-generation'
import { weekdayName } from '@/lib/series-pattern-words'
import { daySlots, nextSlotNumber, ruleWeekdays, variantAt } from '@/lib/series-slots'

type SeriesRow = (typeof eventSeries)['$inferSelect']

/** A merge takes two series at least and seven at most. */
export const MIN_MERGE_SOURCES = 2
export const MAX_MERGE_SOURCES = 7

/** What the plan reads of each source. */
export type MergeSourceRow = Pick<
  SeriesRow,
  | 'id'
  | 'title'
  | 'description'
  | 'location'
  | 'color'
  | 'visibility'
  | 'locationVisible'
  | 'descriptionVisible'
  | 'tracked'
  | 'weeklyTarget'
  | 'details'
  | 'fixed'
  | 'remindMinutesBefore'
  | 'usesGear'
  | 'freq'
  | 'weekdays'
  | 'startMinutes'
  | 'durationMin'
  | 'timeZone'
  | 'until'
  | 'startsAt'
  | 'dayVariants'
  | 'slots'
  | 'mergedIntoId'
>

/** The merged series' own fields: every rule and fill column the merge writes. */
export interface MergedTarget {
  readonly title: string
  readonly description: string | null
  readonly location: string | null
  readonly color: string | null
  readonly visibility: SeriesRow['visibility']
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  readonly details: SeriesRow['details']
  readonly fixed: boolean
  readonly remindMinutesBefore: number | null
  readonly usesGear: boolean
  readonly freq: 'weekly'
  readonly weekdays: readonly number[]
  readonly dayOfMonth: null
  readonly nthOrdinal: null
  readonly nthWeekday: null
  readonly month: null
  readonly startMinutes: number
  readonly durationMin: number
  readonly timeZone: string | null
  readonly until: Date | null
  readonly startsAt: null
  readonly importOffsetMin: 0
  readonly dayVariants: readonly DayVariant[]
  readonly slots: readonly SeriesSlot[]
}

/** One time of one day of the merged week, as the preview lists it. */
export interface MergeDay {
  readonly weekday: number
  readonly sourceId: string
  readonly sourceTitle: string
  readonly title: string
  readonly startMinutes: number
  readonly durationMin: number
  /** The description the merged series keeps on that day; null when it has none. */
  readonly description: string | null
}

/**
 * A time of a source that is an extra time of the merged series
 * (cybond-specs#58), on every day but `baseDays`: on those it is the first
 * there, so it is the merged series' own time.
 */
export interface MergedSlot {
  readonly sourceId: string
  /** Its number on the source. */
  readonly ownSlot: number
  /** Its number on the merged series. */
  readonly slot: number
  readonly baseDays: readonly number[]
}

/** The columns of a series or an event that say who sees what of it. */
export const SHARING_FIELDS = ['visibility', 'locationVisible', 'descriptionVisible'] as const

/** Who sees the merged series' events, as the merge sets it. */
export interface MergedSharing {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  /** Whether the sources differ in any of these, so the merge took the strictest. */
  readonly mixed: boolean
}

export interface SeriesMergePlan {
  readonly target: MergedTarget
  /** By weekday, then time. */
  readonly days: readonly MergeDay[]
  readonly slots: readonly MergedSlot[]
  /** The source whose time each weekday has as the merged series' own. */
  readonly baseOwners: ReadonlyMap<number, string>
  /** The source the merged series takes its own time and settings from. */
  readonly baseId: string
  readonly sharing: MergedSharing
}

/** Least to most strict: a later one shows a friend less. */
export const VISIBILITY_STRICTNESS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

/**
 * The merged series' sharing: the strictest source's visibility, and a place
 * or description shown only when every source shows it, so a merge never
 * shows a friend more of a day than its own series did.
 */
export function mergedSharing(sources: readonly Omit<MergedSharing, 'mixed'>[]): MergedSharing {
  const strictness = (row: Omit<MergedSharing, 'mixed'>): number =>
    VISIBILITY_STRICTNESS.indexOf(row.visibility)
  const visibility = VISIBILITY_STRICTNESS[Math.max(...sources.map(strictness))]!
  const locationVisible = sources.every((row) => row.locationVisible)
  const descriptionVisible = sources.every((row) => row.descriptionVisible)
  const mixed = sources.some(
    (row) =>
      row.visibility !== visibility ||
      row.locationVisible !== locationVisible ||
      row.descriptionVisible !== descriptionVisible,
  )
  return { visibility, locationVisible, descriptionVisible, mixed }
}

/** One time of one source on one of its weekdays, its variant applied. */
interface DayValues {
  readonly title: string
  readonly description: string | null
  readonly startMinutes: number
  readonly durationMin: number
  readonly details: SeriesRow['details']
}

const VARIANT_KEYS = ['title', 'description', 'startMinutes', 'durationMin', 'details'] as const

/** Separators a shared prefix may end on: "Gym - push" and "Gym - pull" share "Gym". */
const TRAILING_SEPARATORS = /[\s\-–—:·,/|]+$/u
const WORD_CHARACTER = /[\p{L}\p{N}]/u

/** A value as JSON compares it: dates as instants, object keys sorted (jsonb reorders them). */
function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

/** The same JSON: a stored value and its planned copy, `details` included. */
function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
}

/**
 * The name a merge suggests: the titles' common start, matched without regard
 * to case and spelled as the first title has it, cut back to a whole word and
 * trimmed of spaces and separators. With nothing shared, the first title that
 * has any text.
 */
export function suggestedMergeName(titles: readonly string[]): string {
  const first = titles[0] ?? ''
  let length = first.length
  for (const title of titles) {
    let shared = 0
    while (
      shared < Math.min(length, title.length) &&
      first[shared]!.toLowerCase() === title[shared]!.toLowerCase()
    ) {
      shared += 1
    }
    length = shared
  }
  const cutsWord = titles.some(
    (title) =>
      length > 0 &&
      WORD_CHARACTER.test(title[length - 1]!) &&
      WORD_CHARACTER.test(title[length] ?? ''),
  )
  let prefix = first.slice(0, length)
  if (cutsWord) prefix = prefix.replace(/[\p{L}\p{N}]+$/u, '')
  const name = prefix.replace(TRAILING_SEPARATORS, '').trim()
  return name !== '' ? name : (titles.find((title) => title.trim() !== '')?.trim() ?? '')
}

/**
 * The sources in the order their days fall, Sunday first, then by their time:
 * the first one is the base. Then by id, so the order, and every number a
 * merge gives from it, is the same however the rows were read.
 */
export function inWeekOrder<S extends MergeSourceRow>(sources: readonly S[]): S[] {
  const firstDay = (row: MergeSourceRow): number => Math.min(...ruleWeekdays(row))
  return [...sources].sort(
    (a, b) =>
      firstDay(a) - firstDay(b) || a.startMinutes - b.startMinutes || (a.id < b.id ? -1 : 1),
  )
}

/** One time of a source on one weekday, and whether it is the merged series' own there. */
interface MergeEntry {
  readonly row: MergeSourceRow
  readonly weekday: number
  readonly ownSlot: number
  readonly startMinutes: number
  /** The first source on a weekday gives it its own time; every other time is an extra one. */
  readonly isBase: boolean
}

/** Every time of `ordered`'s week, by source, its weekdays, then its own numbers. */
function mergeEntries(ordered: readonly MergeSourceRow[]): MergeEntry[] {
  const taken = new Set<number>()
  return ordered.flatMap((row) =>
    ruleWeekdays(row).flatMap((weekday) => {
      const first = !taken.has(weekday)
      taken.add(weekday)
      return daySlots(row, weekday)
        .map(({ slot, startMinutes }) => ({
          row,
          weekday,
          ownSlot: slot,
          startMinutes,
          isBase: first && slot === BASE_SLOT,
        }))
        .sort((a, b) => a.ownSlot - b.ownSlot)
    }),
  )
}

/** The sources' times that are extra ones on some weekday, numbered from `firstSlot`. */
function extraSlots(entries: readonly MergeEntry[], firstSlot: number): MergedSlot[] {
  const extras = new Map<string, Omit<MergedSlot, 'slot' | 'baseDays'>>()
  for (const { row, ownSlot, isBase } of entries) {
    if (!isBase) extras.set(`${row.id}/${ownSlot}`, { sourceId: row.id, ownSlot })
  }
  return [...extras.values()].map(({ sourceId, ownSlot }, index) => ({
    sourceId,
    ownSlot,
    slot: firstSlot + index,
    baseDays: entries
      .filter((entry) => entry.isBase && entry.row.id === sourceId && entry.ownSlot === ownSlot)
      .map((entry) => entry.weekday),
  }))
}

/**
 * The merged series' number for an event of `sourceId` in its `slot` on
 * `weekday`. A number no time of the source has now (its time was removed) is
 * kept as it is: `firstSlot` is above every one of those.
 */
export function mergedSlotFor(
  slots: readonly MergedSlot[],
  { sourceId, slot, weekday }: { sourceId: string; slot: number; weekday: number },
): number {
  const extra = slots.find((entry) => entry.sourceId === sourceId && entry.ownSlot === slot)
  return extra === undefined || extra.baseDays.includes(weekday) ? slot : extra.slot
}

/** A series as `mergeRoots` reads it: the series it was merged into, if any. */
export interface MergeLink {
  readonly id: string
  readonly mergedIntoId?: string | null
}

/**
 * Each series' root: the series it was merged up into, at any depth, or itself
 * when it was never merged. A parent not among the rows ends the walk there,
 * and a cycle (which no merge writes) stops instead of looping.
 */
export function mergeRoots(rows: readonly MergeLink[]): Map<string, string> {
  const parentOf = new Map(rows.map((row) => [row.id, row.mergedIntoId ?? null]))
  const roots = new Map<string, string>()
  for (const row of rows) {
    const seen = new Set([row.id])
    let root = row.id
    let parent = parentOf.get(root)
    while (parent != null && parentOf.has(parent) && !seen.has(parent)) {
      seen.add(parent)
      root = parent
      parent = parentOf.get(root)
    }
    roots.set(row.id, root)
  }
  return roots
}

/** The zone a series's weekdays are read in. */
export function zoneOf(row: MergeSourceRow): string {
  return row.timeZone ?? DEFAULT_TIME_ZONE
}

export interface MergeRefusalContext {
  readonly now: Date
}

/**
 * What the person should know before these series merge, each in one plain
 * sentence for the preview, in week order; none of them holds the merge back
 * (cybond-specs#90). `followed` holds the sources Google's import still writes.
 */
export function mergeNotices(
  sources: readonly MergeSourceRow[],
  { followed }: { readonly followed: ReadonlySet<string> },
): string[] {
  return inWeekOrder(sources)
    .filter((row) => followed.has(row.id))
    .map(
      (row) =>
        `“${row.title}” comes from Google Calendar. After this, Cybond is in charge of it, and later changes in Google no longer reach it.`,
    )
}

/**
 * Why these series cannot merge, each in a sentence for the preview; empty
 * when they can. Each source must repeat on set weekdays (one that runs every
 * day is on all seven, cybond-specs#90) and have started and not ended, and was
 * not merged already; no two may start together on a weekday,
 * nor need more extra times than a series holds (cybond-specs#58); and they must
 * share a zone and an end, which neither a variant nor an extra time can carry.
 */
export function mergeRefusals(
  sources: readonly MergeSourceRow[],
  { now }: MergeRefusalContext,
): string[] {
  const refusals: string[] = []
  const weekly: MergeSourceRow[] = []
  for (const row of inWeekOrder(sources)) {
    const name = `“${row.title}”`
    if (row.mergedIntoId !== null) {
      refusals.push(`${name} is already merged into another series.`)
      continue
    }
    if (ruleWeekdays(row).length === 0) {
      refusals.push(`${name} doesn’t repeat on set weekdays.`)
      continue
    }
    if (row.until !== null && row.until.getTime() <= now.getTime()) {
      refusals.push(`${name} has ended.`)
    }
    // The merged series starts now: a source's days before its own start would generate.
    if (row.startsAt !== null && row.startsAt.getTime() > now.getTime()) {
      refusals.push(`${name} hasn’t started yet. Merge it once it starts.`)
    }
    weekly.push(row)
  }
  const entries = mergeEntries(weekly)
  const starts = new Map<string, string>()
  for (const { row, weekday, startMinutes } of entries) {
    const start = `${weekday}/${startMinutes}`
    const other = starts.get(start)
    if (other === undefined) starts.set(start, row.title)
    else {
      refusals.push(
        `“${other}” and “${row.title}” both start at the same time on ${weekdayName(weekday)}.`,
      )
    }
  }
  const extra = extraSlots(entries, BASE_SLOT + 1).length
  if (extra > MAX_SERIES_SLOTS) {
    refusals.push(
      `Together these series need ${extra} extra times. One series holds ${MAX_SERIES_SLOTS} at most.`,
    )
  }
  if (new Set(sources.map(zoneOf)).size > 1) {
    refusals.push('The series are in different time zones.')
  }
  if (new Set(sources.map((row) => row.until?.getTime() ?? null)).size > 1) {
    refusals.push('The series end on different dates.')
  }
  return refusals
}

/** What one of a source's times is before its variants: the source's own fields, its time read. */
function slotValues(row: MergeSourceRow, ownSlot: number): DayValues {
  const own = row.slots.find((entry) => entry.slot === ownSlot)
  return {
    title: own?.title ?? row.title,
    description: row.description,
    startMinutes: own?.startMinutes ?? row.startMinutes,
    durationMin: own?.durationMin ?? row.durationMin,
    details: row.details,
  }
}

/** One of a source's times on `weekday`, its variant for the day applied. */
function dayValues(row: MergeSourceRow, weekday: number, ownSlot: number): DayValues {
  const variant = variantAt(row.dayVariants, weekday, ownSlot)
  const own = slotValues(row, ownSlot)
  return {
    title: variant?.title ?? own.title,
    description:
      variant !== undefined && variant.description !== undefined
        ? variant.description
        : own.description,
    startMinutes: variant?.startMinutes ?? own.startMinutes,
    durationMin: variant?.durationMin ?? own.durationMin,
    details: variant?.details ?? own.details,
  }
}

/** How many sessions a week a source has: every time of every one of its weekdays. */
function sessionsOf(row: MergeSourceRow): number {
  return ruleWeekdays(row).reduce((sum, weekday) => sum + daySlots(row, weekday).length, 0)
}

/**
 * The merged series, named `title`, from sources `mergeRefusals` passed. Its
 * week is every source's weekdays; its base (time, length, description,
 * details, colour, place, reminder) is the first source's in week order, and
 * each source's day becomes that weekday's variant, holding only what differs
 * from the base, so each day still generates what its source did. Its sharing
 * is the strictest source's (`mergedSharing`). On a weekday two sources share,
 * the first keeps that place and every other time becomes an extra one
 * (cybond-specs#58), numbered from `firstSlot`, with its own title and, per
 * weekday, a variant for what else differs. An extra time always names its
 * title, so renaming the merged series changes nothing here and Undo still
 * finds the merge as it was. It is tracked, fixed or using gear when any source
 * is; its weekly target, when any source has one, adds up each source's (or its
 * sessions a week), capped at the largest allowed. Zone and end are the
 * sources' shared ones.
 */
export function planSeriesMerge(
  sources: readonly MergeSourceRow[],
  title: string,
  firstSlot: number = nextSlotNumber([]),
): SeriesMergePlan {
  const ordered = inWeekOrder(sources)
  const base = ordered[0]!
  const sharing = mergedSharing(ordered)
  const entries = mergeEntries(ordered)
  const slots = extraSlots(entries, firstSlot)
  const merged = entries
    .map(({ row, weekday, ownSlot }) => ({
      row,
      weekday,
      slot: mergedSlotFor(slots, { sourceId: row.id, slot: ownSlot, weekday }),
      values: dayValues(row, weekday, ownSlot),
    }))
    .sort((a, b) => a.weekday - b.weekday || a.slot - b.slot)
  const weekdays = [...new Set(merged.map((entry) => entry.weekday))]
  const targetSlots = slots.map(({ sourceId, ownSlot, slot }): SeriesSlot => {
    const own = slotValues(
      ordered.find((row) => row.id === sourceId)!,
      ownSlot,
    )
    const { startMinutes, durationMin } = own
    const on = merged.filter((entry) => entry.slot === slot).map((entry) => entry.weekday)
    const [first, ...rest] = on
    return {
      slot,
      startMinutes,
      durationMin,
      title: own.title,
      ...(on.length < weekdays.length && { weekdays: [first!, ...rest] }),
    }
  })
  const baseValues: DayValues = {
    title,
    description: base.description,
    startMinutes: base.startMinutes,
    durationMin: base.durationMin,
    details: base.details,
  }
  const dayVariants = merged.flatMap(({ weekday, slot, values }) => {
    const usual = { ...baseValues, ...targetSlots.find((entry) => entry.slot === slot) }
    const changed = VARIANT_KEYS.filter((key) => !sameValue(values[key], usual[key]))
    if (changed.length === 0) return []
    const at = slot === BASE_SLOT ? { weekday } : { weekday, slot }
    return [{ ...at, ...Object.fromEntries(changed.map((key) => [key, values[key]])) }]
  }) as DayVariant[]
  const targets = ordered.map((row) => row.weeklyTarget)
  const weeklyTarget = targets.every((target) => target === null)
    ? null
    : Math.min(
        MAX_WEEKLY_TARGET,
        ordered.reduce((sum, row) => sum + (row.weeklyTarget ?? sessionsOf(row)), 0),
      )

  return {
    target: {
      title,
      description: base.description,
      location: base.location,
      color: base.color,
      visibility: sharing.visibility,
      locationVisible: sharing.locationVisible,
      descriptionVisible: sharing.descriptionVisible,
      tracked: ordered.some((row) => row.tracked),
      weeklyTarget,
      details: base.details,
      fixed: ordered.some((row) => row.fixed),
      remindMinutesBefore: base.remindMinutesBefore,
      usesGear: ordered.some((row) => row.usesGear),
      freq: 'weekly',
      weekdays,
      dayOfMonth: null,
      nthOrdinal: null,
      nthWeekday: null,
      month: null,
      startMinutes: base.startMinutes,
      durationMin: base.durationMin,
      timeZone: base.timeZone,
      until: base.until,
      startsAt: null,
      importOffsetMin: 0,
      dayVariants,
      slots: targetSlots,
    },
    days: merged
      .map(({ row, weekday, values }) => ({
        weekday,
        sourceId: row.id,
        sourceTitle: row.title,
        title: values.title,
        startMinutes: values.startMinutes,
        durationMin: values.durationMin,
        description: values.description,
      }))
      .sort((a, b) => a.weekday - b.weekday || a.startMinutes - b.startMinutes),
    slots,
    baseOwners: new Map(
      merged
        .filter((entry) => entry.slot === BASE_SLOT)
        .map((entry) => [entry.weekday, entry.row.id]),
    ),
    baseId: base.id,
    sharing,
  }
}

/** A stored series, field by field, as `mergedTargetMatches` compares it. */
export type MergedTargetFields = { readonly [K in keyof MergedTarget]: unknown }

/**
 * Whether the merged series still stands as the merge wrote it: every field
 * but its name. Undo is offered only then, so an edit to the merged series
 * (its days, times, settings or end) is never thrown away by an Undo.
 */
export function mergedTargetMatches(row: MergedTargetFields, planned: MergedTarget): boolean {
  return (Object.keys(planned) as (keyof MergedTarget)[])
    .filter((key) => key !== 'title')
    .every((key) => sameValue(row[key], planned[key]))
}

/** What the merged series' mark is worked out from, of each source as the merge read it. */
export type MergeMarkRow = Pick<SeriesRow, 'until' | 'generatedThrough'>

/**
 * The mark a merge at `mergedAt` gives the merged series: the furthest any of
 * its sources is generated to, or would be then. Every session of it up to
 * there is one the merge moved or made, each with a record.
 */
export function mergeMark(sources: readonly MergeMarkRow[], mergedAt: Date): Date {
  const window = resolveGenerationWindow(mergedAt)
  return new Date(
    Math.max(
      ...sources.map((row) =>
        nextGeneratedThrough(window, row.until, row.generatedThrough).getTime(),
      ),
    ),
  )
}

/** One event of the merged series as Undo reads it, with what the merge recorded of it. */
export interface MergedEventState {
  readonly id: string
  readonly startAt: Date | null
  readonly status: 'pending' | 'completed'
  readonly checkedIn: boolean
  readonly seriesSlot: number
  readonly record: {
    readonly kind: 'reparented' | 'inserted'
    readonly fromSeriesId: string | null
  } | null
}

export interface MergeUndoContext {
  readonly now: Date
  /** The merged series' zone, its weekdays read in it. */
  readonly timeZone: string | null
  /** The source of each weekday's own time (`baseOwners`). */
  readonly owners: ReadonlyMap<number, string>
  /** The merged series' extra times, each its source's. */
  readonly slots: readonly MergedSlot[]
  /** The source an event on no source's weekday goes back to: the base. */
  readonly fallback: string
}

export interface MergeUndoPlan {
  /** The events each source takes back, by source id. */
  readonly moves: Map<string, string[]>
  /** The merged series' own untouched upcoming rows, which the sources generate again. */
  readonly deletes: string[]
}

/**
 * Where each of the merged series' events goes on Undo. An event the merge
 * moved goes back to its source, whatever happened to it since. A row the
 * merged series made itself (at the merge, or by later generation) is
 * deleted while it is upcoming, pending and has no check-in, since its
 * source generates it again; otherwise (done, checked in, or past) it is kept
 * and goes to the source it was made for, or to the source of its extra time
 * or of its weekday.
 */
export function planMergeUndo(
  events: readonly MergedEventState[],
  { now, timeZone, owners, slots, fallback }: MergeUndoContext,
): MergeUndoPlan {
  const moves = new Map<string, string[]>()
  const deletes: string[] = []
  const move = (seriesId: string, eventId: string): void => {
    moves.set(seriesId, [...(moves.get(seriesId) ?? []), eventId])
  }
  const ownerOf = ({ startAt, seriesSlot }: MergedEventState): string => {
    const extra = slots.find((entry) => entry.slot === seriesSlot)
    if (extra !== undefined) return extra.sourceId
    if (startAt === null) return fallback
    const day = zonedWallClock(timeZone ?? DEFAULT_TIME_ZONE, startAt)
    return owners.get(localWeekday(day.year, day.month, day.day)) ?? fallback
  }
  for (const event of events) {
    const { record } = event
    if (record?.kind === 'reparented' && record.fromSeriesId !== null) {
      move(record.fromSeriesId, event.id)
      continue
    }
    const untouched = event.status === 'pending' && !event.checkedIn
    if (untouched && event.startAt !== null && event.startAt.getTime() > now.getTime()) {
      deletes.push(event.id)
      continue
    }
    move(record?.fromSeriesId ?? ownerOf(event), event.id)
  }
  return { moves, deletes }
}
