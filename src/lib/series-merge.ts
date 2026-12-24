// Merging series (cybond-specs#57, slice 2): the pure plan. Pure and
// client-safe: no server import. The core (src/server/core/series-merge.ts)
// reads the sources, asks here what refuses the merge and what the merged
// series is, writes it, and on Undo asks here where each of the merged
// series' events goes back to. Model: docs/agents/series-and-habits.md.
import type { eventSeries } from '@/db/schema'
import type { DayVariant } from '@/lib/schemas/series-variants'
import type { Visibility } from '@/lib/schemas/visibility'
import { MAX_WEEKLY_TARGET } from '@/lib/schemas/tracking'
import { DEFAULT_TIME_ZONE, localWeekday, zonedWallClock } from '@/lib/series-generation'
import { weekdayName } from '@/lib/series-pattern-words'

type SeriesRow = (typeof eventSeries)['$inferSelect']

/** A merge takes two series at least; with no weekday shared, seven at most. */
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
}

/** One day of the merged week, as the preview lists it. */
export interface MergeDay {
  readonly weekday: number
  readonly sourceId: string
  readonly sourceTitle: string
  readonly title: string
  readonly startMinutes: number
  readonly durationMin: number
}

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
  readonly days: readonly MergeDay[]
  readonly sharing: MergedSharing
}

/** Least to most strict: a later one shows a friend less. */
export const VISIBILITY_STRICTNESS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

/**
 * The merged series' sharing: the strictest source's visibility, and a place
 * or description shown only when every source shows it, so a merge never
 * shows a friend more of a day than its own series did.
 */
function mergedSharing(sources: readonly MergeSourceRow[]): MergedSharing {
  const strictness = (row: MergeSourceRow): number => VISIBILITY_STRICTNESS.indexOf(row.visibility)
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

/** What a source's day is, its own variant applied. */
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

/** A source's weekdays; none for a series that repeats on no set weekdays. */
function daysOf(row: MergeSourceRow): readonly number[] {
  return row.weekdays ?? []
}

/** The sources in the order their days fall, Sunday first: the first one is the base. */
export function inWeekOrder<S extends MergeSourceRow>(sources: readonly S[]): S[] {
  const firstDay = (row: MergeSourceRow): number => Math.min(...daysOf(row))
  return [...sources].sort((a, b) => firstDay(a) - firstDay(b))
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

function zoneOf(row: MergeSourceRow): string {
  return row.timeZone ?? DEFAULT_TIME_ZONE
}

export interface MergeRefusalContext {
  readonly now: Date
  /** The sources a Google Calendar link points at, or at one of whose events. */
  readonly googleLinked: ReadonlySet<string>
}

/**
 * Why these series cannot merge, each in a sentence for the preview; empty
 * when they can. Each source must be a weekly series on set weekdays that has
 * started and not ended, was not merged already and does not come from Google Calendar
 * (the import owns its rule); no two may share a weekday, since a series holds
 * one occurrence a day; and they must share a zone and an end, which a weekday
 * variant cannot carry.
 */
export function mergeRefusals(
  sources: readonly MergeSourceRow[],
  { now, googleLinked }: MergeRefusalContext,
): string[] {
  const refusals: string[] = []
  const owners = new Map<number, MergeSourceRow>()
  for (const row of inWeekOrder(sources)) {
    const name = `“${row.title}”`
    if (row.mergedIntoId !== null) {
      refusals.push(`${name} is already merged into another series.`)
      continue
    }
    if (googleLinked.has(row.id)) refusals.push(`${name} comes from Google Calendar.`)
    if (row.freq !== 'weekly' || daysOf(row).length === 0) {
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
    for (const weekday of daysOf(row)) {
      const owner = owners.get(weekday)
      if (owner === undefined) owners.set(weekday, row)
      else refusals.push(`“${owner.title}” and ${name} both fall on ${weekdayName(weekday)}.`)
    }
  }
  if (new Set(sources.map(zoneOf)).size > 1) {
    refusals.push('The series are in different time zones.')
  }
  if (new Set(sources.map((row) => row.until?.getTime() ?? null)).size > 1) {
    refusals.push('The series end on different dates.')
  }
  return refusals
}

/** A source's own values on `weekday`, its variant for the day applied. */
function dayValues(row: MergeSourceRow, weekday: number): DayValues {
  const variant = row.dayVariants.find((entry) => entry.weekday === weekday)
  return {
    title: variant?.title ?? row.title,
    description:
      variant !== undefined && variant.description !== undefined
        ? variant.description
        : row.description,
    startMinutes: variant?.startMinutes ?? row.startMinutes,
    durationMin: variant?.durationMin ?? row.durationMin,
    details: variant?.details ?? row.details,
  }
}

/**
 * The merged series, named `title`, from sources `mergeRefusals` passed. Its
 * week is every source's weekdays; its base (time, length, description,
 * details, colour, place, reminder) is the first source's in week order, and
 * each source's day becomes that weekday's variant, holding only what differs
 * from the base, so each day still generates what its source did. Its sharing
 * is the strictest source's (`mergedSharing`). It is tracked, fixed or using gear when any source is; its weekly
 * target, when any source has one, adds up each source's (or its day count),
 * capped at the largest allowed. Zone and end are the sources' shared ones.
 */
export function planSeriesMerge(
  sources: readonly MergeSourceRow[],
  title: string,
): SeriesMergePlan {
  const ordered = inWeekOrder(sources)
  const base = ordered[0]!
  const sharing = mergedSharing(ordered)
  const days: MergeDay[] = ordered
    .flatMap((row) =>
      daysOf(row).map((weekday) => ({ row, weekday, values: dayValues(row, weekday) })),
    )
    .sort((a, b) => a.weekday - b.weekday)
    .map(({ row, weekday, values }) => ({
      weekday,
      sourceId: row.id,
      sourceTitle: row.title,
      title: values.title,
      startMinutes: values.startMinutes,
      durationMin: values.durationMin,
    }))
  const baseValues: DayValues = {
    title,
    description: base.description,
    startMinutes: base.startMinutes,
    durationMin: base.durationMin,
    details: base.details,
  }
  const dayVariants = days.flatMap(({ weekday, sourceId }) => {
    const values = dayValues(
      ordered.find((row) => row.id === sourceId)!,
      weekday,
    )
    const changed = VARIANT_KEYS.filter((key) => !sameValue(values[key], baseValues[key]))
    if (changed.length === 0) return []
    return [Object.fromEntries([['weekday', weekday], ...changed.map((key) => [key, values[key]])])]
  }) as DayVariant[]
  const targets = ordered.map((row) => row.weeklyTarget)
  const weeklyTarget = targets.every((target) => target === null)
    ? null
    : Math.min(
        MAX_WEEKLY_TARGET,
        ordered.reduce((sum, row) => sum + (row.weeklyTarget ?? daysOf(row).length), 0),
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
      weekdays: days.map((day) => day.weekday),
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
    },
    days,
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

/** One event of the merged series as Undo reads it, with what the merge recorded of it. */
export interface MergedEventState {
  readonly id: string
  readonly startAt: Date | null
  readonly status: 'pending' | 'completed'
  readonly checkedIn: boolean
  readonly record: {
    readonly kind: 'reparented' | 'inserted'
    readonly fromSeriesId: string | null
  } | null
}

export interface MergeUndoContext {
  readonly now: Date
  /** The merged series' zone, its weekdays read in it. */
  readonly timeZone: string | null
  /** Each weekday's source. */
  readonly owners: ReadonlyMap<number, string>
  /** The source an event on no source's weekday goes back to: the base. */
  readonly fallback: string
}

/** An untouched upcoming row the merged series made, and the source whose day it stands on. */
export interface MergeUndoDelete {
  readonly id: string
  readonly startAt: Date
  readonly sourceId: string
}

export interface MergeUndoPlan {
  /** The events each source takes back, by source id. */
  readonly moves: Map<string, string[]>
  /** The merged series' own untouched upcoming rows: each source gets its own in their place. */
  readonly deletes: MergeUndoDelete[]
}

/**
 * Where each of the merged series' events goes on Undo. An event the merge
 * moved goes back to its source, whatever happened to it since. A row the
 * merged series made itself (at the merge, or by later generation) is
 * deleted while it is upcoming, pending and has no check-in, since its
 * source gets its own in its place; otherwise (done, checked in, or past) it is kept
 * and goes to the source it was made for, or to the source of its weekday.
 */
export function planMergeUndo(
  events: readonly MergedEventState[],
  { now, timeZone, owners, fallback }: MergeUndoContext,
): MergeUndoPlan {
  const moves = new Map<string, string[]>()
  const deletes: MergeUndoDelete[] = []
  const move = (seriesId: string, eventId: string): void => {
    moves.set(seriesId, [...(moves.get(seriesId) ?? []), eventId])
  }
  const ownerOf = (startAt: Date | null): string => {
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
    const { id, startAt } = event
    const sourceId = record?.fromSeriesId ?? ownerOf(startAt)
    const untouched = event.status === 'pending' && !event.checkedIn
    if (untouched && startAt !== null && startAt.getTime() > now.getTime()) {
      deletes.push({ id, startAt, sourceId })
      continue
    }
    move(sourceId, id)
  }
  return { moves, deletes }
}

/** One source as Undo restores it, with every slot its rule has from now to the merged series' mark. */
export interface MergeUndoSource {
  readonly id: string
  readonly generatedThrough: Date | null
  readonly slots: readonly Date[]
}

/** A session Undo writes for a source itself, in place of the rows it deletes at that start. */
export interface MergeUndoSlot {
  readonly sourceId: string
  readonly startAt: Date
  /** Every row deleted at that start: more than one where a person moved one exactly onto another. */
  readonly replaces: readonly string[]
}

/** The rows Undo deletes that need more than their source's own generation to stand again. */
export interface MergeUndoRemake {
  /** The slots up to their source's mark with a row exactly on them: Undo makes these itself. */
  readonly again: MergeUndoSlot[]
  /** Rows a person moved off their slot: they go to their source as they stand. */
  readonly handedBack: MergeUndoDelete[]
}

/**
 * What Undo owes for the rows it deletes (`deletes`). A source generates only
 * past its own mark, and a rule edit while merged replaced the rows it had
 * made before it, so a slot up to the mark comes back only where a row stands
 * exactly on it: one a person deleted while merged stays gone, unless another
 * was moved exactly onto it. A slot that already has a row going back (`kept`)
 * is not made twice.
 *
 * No row stores the slot it was moved from. While every slot past the marks
 * still has its row (`standing`), a moved one can only come from before them,
 * where nothing would replace it, so it is handed back. Otherwise it may come
 * from a slot its source is about to generate again, and stays deleted.
 */
export function planUndoRemake(
  sources: readonly MergeUndoSource[],
  deletes: readonly MergeUndoDelete[],
  { kept, standing }: { readonly kept: readonly Date[]; readonly standing: readonly Date[] },
): MergeUndoRemake {
  const keptAt = new Set(kept.map((at) => at.getTime()))
  const standingAt = new Set(standing.map((at) => at.getTime()))
  const plans = new Map(
    sources.map(({ id, generatedThrough, slots }) => {
      const mark = generatedThrough?.getTime() ?? 0
      const at = slots.map((slot) => slot.getTime())
      return [id, { slots: new Set(at), mark, late: at.filter((ms) => ms > mark) }]
    }),
  )
  const isOnSlot = ({ sourceId, startAt }: MergeUndoDelete): boolean =>
    plans.get(sourceId)?.slots.has(startAt.getTime()) === true
  const due = deletes.filter((row) => {
    const at = row.startAt.getTime()
    return isOnSlot(row) && at <= plans.get(row.sourceId)!.mark && !keptAt.has(at)
  })
  // One row a slot, also where a person moved a second one exactly onto it.
  const slotsDue = new Map(due.map((row) => [row.startAt.getTime(), row]))
  const again = [...slotsDue].map(([at, { sourceId, startAt }]) => ({
    sourceId,
    startAt,
    replaces: deletes.filter((row) => row.startAt.getTime() === at).map((row) => row.id),
  }))
  const isLateSlotEmpty = [...plans.values()].some(({ late }) =>
    late.some((ms) => !standingAt.has(ms)),
  )
  return { again, handedBack: isLateSlotEmpty ? [] : deletes.filter((row) => !isOnSlot(row)) }
}
