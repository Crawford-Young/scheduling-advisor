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
import { DAYS_PER_WEEK } from '@/lib/iso-date'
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
  | 'dayOfMonth'
  | 'nthOrdinal'
  | 'nthWeekday'
  | 'month'
  | 'startMinutes'
  | 'durationMin'
  | 'timeZone'
  | 'until'
  | 'generatedThrough'
  | 'importFrom'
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
  readonly freq: SeriesRow['freq']
  readonly weekdays: readonly number[] | null
  readonly dayOfMonth: number | null
  readonly nthOrdinal: number | null
  readonly nthWeekday: number | null
  readonly month: number | null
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
  /** The sources kept aside (`mergeParts`), whose planned sessions stay as they are. */
  readonly aside: ReadonlySet<string>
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
 * The sources in the order their days fall, Sunday first, then by their time,
 * one on no set weekday last. Then by id, so the order, and every number a
 * merge gives from it, is the same however the rows were read.
 */
export function inWeekOrder<S extends MergeSourceRow>(sources: readonly S[]): S[] {
  const firstDay = (row: MergeSourceRow): number => Math.min(DAYS_PER_WEEK, ...ruleWeekdays(row))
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

/** How many extra times the merged series of `sources` holds. */
function extraTimes(sources: readonly MergeSourceRow[]): number {
  return extraSlots(mergeEntries(sources), BASE_SLOT + 1).length
}

/** What a merge does with each source. */
export interface MergeParts<S extends MergeSourceRow> {
  /** Their days make up the merged series' rule. One at least, the base first. */
  readonly joined: readonly S[]
  /** No part of that rule: their planned sessions stay as they are, with no new ones after. */
  readonly aside: readonly S[]
}

/**
 * Whether `row` makes no more sessions after `at`: it has ended, or it is the
 * import's and made every session up to its end. Google ends a series so when it
 * cuts a later part off, and that part is a series of its own, which would stand
 * twice beside a rule that runs on (cybond-specs#90).
 */
export function isFinished(row: MergeSourceRow, at: Date): boolean {
  if (row.until === null) return false
  return (
    row.until <= at ||
    (row.importFrom !== null && row.generatedThrough !== null && row.until <= row.generatedThrough)
  )
}

/**
 * Which sources a merge at `at` runs as one rule (cybond-specs#90), each list in
 * week order. One is kept aside when it is finished (`isFinished`), is not on set
 * weekdays, is in another zone than the first, or would need more extra times
 * than a series holds. With none on set weekdays, the first one's own rule is the
 * merged series'; when all are finished, that of the one that ends last.
 */
export function mergeParts<S extends MergeSourceRow>(
  sources: readonly S[],
  at: Date,
): MergeParts<S> {
  const ordered = inWeekOrder(sources)
  const live = ordered.filter((row) => !isFinished(row, at))
  // Sorted, so any on set weekdays come first. Non-null: a finished one has an end.
  const base = live[0] ?? ordered.reduce((last, row) => (row.until! > last.until! ? row : last))
  const joined: S[] = [base]
  for (const row of live.slice(1)) {
    if (
      ruleWeekdays(row).length > 0 &&
      zoneOf(row) === zoneOf(base) &&
      extraTimes([...joined, row]) <= MAX_SERIES_SLOTS
    ) {
      joined.push(row)
    }
  }
  return { joined, aside: ordered.filter((row) => !joined.includes(row)) }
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
export function zoneOf(row: Pick<MergeSourceRow, 'timeZone'>): string {
  return row.timeZone ?? DEFAULT_TIME_ZONE
}

/**
 * Why these series cannot merge at `at`, each in a sentence for the preview;
 * empty when they can. One already in another series is no series of its own any
 * more, and a second merge would take it out of the first one's Undo. Two that
 * start together would leave one of them without its sessions.
 */
export function mergeRefusals(sources: readonly MergeSourceRow[], at: Date): string[] {
  const merged = inWeekOrder(sources)
    .filter((row) => row.mergedIntoId !== null)
    .map((row) => `“${row.title}” is already merged into another series.`)
  const starts = new Map<string, MergeSourceRow>()
  const together = new Map<string, { titles: string; days: Set<number> }>()
  for (const { row, weekday, startMinutes } of mergeEntries(mergeParts(sources, at).joined)) {
    const start = `${weekday}/${startMinutes}`
    const other = starts.get(start)
    if (other === undefined) {
      starts.set(start, row)
      continue
    }
    const pair = `${other.id}/${row.id}`
    const days = together.get(pair)?.days ?? new Set()
    together.set(pair, { titles: `“${other.title}” and “${row.title}”`, days: days.add(weekday) })
  }
  return [
    ...merged,
    ...[...together.values()].map(
      ({ titles, days }) => `${titles} both start at the same time ${onDays([...days])}.`,
    ),
  ]
}

const AND = new Intl.ListFormat('en-GB', { type: 'conjunction' })

/** "Sep 30, 2026": the day `date` is in `timeZone`. */
function dayIn(timeZone: string, date: Date): string {
  const parts = { month: 'short', day: 'numeric', year: 'numeric' } as const
  return new Intl.DateTimeFormat('en-US', { ...parts, timeZone }).format(date)
}

/** Why `row` runs on no day of a merged series whose first source is `base`. */
function asideReason(row: MergeSourceRow, base: MergeSourceRow): string {
  if (ruleWeekdays(row).length === 0) {
    return `repeats every ${row.freq === 'yearly' ? 'year' : 'month'}, not on set weekdays`
  }
  if (zoneOf(row) !== zoneOf(base)) return 'is in another time zone'
  return 'has more times a day than fit in'
}

interface MergeNoticeContext extends Pick<MergePlanContext, 'at'> {
  /** The sources a Google Calendar link names. */
  readonly google: ReadonlySet<string>
}

/**
 * What the person is told before they confirm (cybond-specs#90), a sentence or
 * two to a line: what holds for the whole merge first, then a line for each
 * source that differs. None holds the merge back. One that has ended, or has
 * made every session up to its end, gets no line: nothing of it changes.
 */
export function mergeNotices(
  sources: readonly MergeSourceRow[],
  { at, google }: MergeNoticeContext,
): string[] {
  const { joined, aside } = mergeParts(sources, at)
  const base = joined[0]!
  const until = mergedEnd(joined, null)
  const named = inWeekOrder(sources).filter((row) => google.has(row.id))
  const titles = [...new Set(named.map((row) => `“${row.title}”`))]
  const them = titles.length > 1 ? 'them' : 'it'
  return [
    ...(titles.length > 0
      ? [
          `${AND.format(titles)} came from Google Calendar. Cybond is in charge of ${them} from now on, so later changes in Google no longer reach ${them}.`,
          `Marking ${them} private in Google no longer makes ${them} private here.`,
        ]
      : []),
    ...(sources.some((row) => row.importFrom !== null)
      ? ['Cy won’t see the merged series unless it looks at your calendar.']
      : []),
    ...(ruleWeekdays(base).length === 0
      ? [`The merged series repeats as “${base.title}” does.`]
      : []),
    ...aside
      .filter((row) => !isFinished(row, at))
      .map(
        (row) =>
          `“${row.title}” ${asideReason(row, base)}. Its planned sessions come along, and no new ones are made after them${google.has(row.id) ? ', even if Google adds a later part' : ''}.`,
      ),
    ...joined
      .filter((row) => row.until !== null && (until === null || row.until < until))
      .map(
        (row) =>
          `“${row.title}” ends on ${dayIn(zoneOf(row), row.until!)}${google.has(row.id) ? ' in Google' : ''}. The merged series goes on after that.`,
      ),
  ]
}

/** "on Monday and Friday", or "every day". */
function onDays(days: readonly number[]): string {
  if (days.length === DAYS_PER_WEEK) return 'every day'
  return `on ${AND.format([...days].sort((a, b) => a - b).map(weekdayName))}`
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

/** The rule a merged series runs when no source that joins it is on set weekdays: the base's own. */
type OwnRule = Pick<
  MergedTarget,
  | 'freq'
  | 'weekdays'
  | 'dayOfMonth'
  | 'nthOrdinal'
  | 'nthWeekday'
  | 'month'
  | 'dayVariants'
  | 'slots'
>

function ownRule(row: MergeSourceRow): OwnRule {
  const { freq, weekdays, dayOfMonth, nthOrdinal, nthWeekday, month, dayVariants, slots } = row
  return { freq, weekdays, dayOfMonth, nthOrdinal, nthWeekday, month, dayVariants, slots }
}

/**
 * The latest end of `joined`, null when one has none, and never before
 * `lastPlanned`: a session already planned past it would otherwise stand on a
 * series that has ended.
 */
function mergedEnd(joined: readonly MergeSourceRow[], lastPlanned: Date | null): Date | null {
  const ends = joined.flatMap((row) => row.until ?? [])
  if (ends.length < joined.length) return null
  return new Date(Math.max(...ends.map(Number), Number(lastPlanned)))
}

export interface MergePlanContext {
  /** When the merge is. */
  readonly at: Date
  /** The first number an extra time takes. */
  readonly firstSlot?: number
  /** The latest upcoming session the merged series does not end before. */
  readonly lastPlanned?: Date | null
  /** The sources kept aside, as the merge recorded them: Undo plans by what the merge did. */
  readonly aside?: ReadonlySet<string>
}

/**
 * The merged series, named `title`, from sources `mergeRefusals` passed. Those
 * that join it (`mergeParts`) are its rule; every source counts for its sharing
 * and for whether it is tracked. Its week is every joined source's weekdays; its base (time, length, description,
 * details, colour, place, reminder) is the first source's in week order, and
 * each source's day becomes that weekday's variant, holding only what differs
 * from the base, so each day still generates what its source did. Its sharing
 * is the strictest source's (`mergedSharing`). On a weekday two sources share,
 * the first keeps that place and every other time becomes an extra one
 * (cybond-specs#58), numbered from `firstSlot`, with its own title and, per
 * weekday, a variant for what else differs. An extra time always names its
 * title, so renaming the merged series changes nothing here and Undo still
 * finds the merge as it was. It is fixed or using gear when any joined source
 * is; its weekly target, when any source has one, adds up each source's (or its
 * sessions a week), capped at the largest allowed. Its zone is the
 * base's, its end the latest one (`mergedEnd`).
 */
export function planSeriesMerge(
  sources: readonly MergeSourceRow[],
  title: string,
  { at: mergedAt, firstSlot = nextSlotNumber([]), lastPlanned = null, aside }: MergePlanContext,
): SeriesMergePlan {
  const ordered =
    aside === undefined
      ? mergeParts(sources, mergedAt).joined
      : inWeekOrder(sources).filter((row) => !aside.has(row.id))
  const joinedIds = new Set(ordered.map((row) => row.id))
  const base = ordered[0]!
  const sharing = mergedSharing(sources)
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
      tracked: sources.some((row) => row.tracked),
      weeklyTarget,
      details: base.details,
      fixed: ordered.some((row) => row.fixed),
      remindMinutesBefore: base.remindMinutesBefore,
      usesGear: ordered.some((row) => row.usesGear),
      ...(weekdays.length > 0
        ? {
            freq: 'weekly',
            weekdays,
            dayOfMonth: null,
            nthOrdinal: null,
            nthWeekday: null,
            month: null,
            dayVariants,
            slots: targetSlots,
          }
        : ownRule(base)),
      startMinutes: base.startMinutes,
      durationMin: base.durationMin,
      timeZone: base.timeZone,
      until: mergedEnd(ordered, lastPlanned),
      startsAt: null,
      importOffsetMin: 0,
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
    aside: new Set(sources.flatMap(({ id }) => (joinedIds.has(id) ? [] : [id]))),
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
