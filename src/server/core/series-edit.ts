import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import {
  and,
  eq,
  exists,
  getTableColumns,
  gt,
  ne,
  not,
  notExists,
  or,
  sql,
  type Column,
  type SQL,
} from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import type { BatchItem } from 'drizzle-orm/batch'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { dropMarks, markEdited, sameContent } from '@/lib/edited-marks'
import { FIXED_EVENT_ERROR, SERIES_FIXED } from '@/lib/fixed-refusals'
import { mergeSeriesDetails } from '@/lib/details-merge'
import { DETAILS_FULL, NOT_FOUND, NO_TIME, SERIES_MERGED } from '@/lib/refusals'
import { logger } from '@/lib/logger'
import {
  MAX_DETAIL_BLOCKS,
  MAX_DETAILS_CHARS,
  findExerciseBlock,
  parseStoredDetails,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import {
  NOT_ON_SERIES_DAY,
  SERIES_DAY_CROSSING_ERROR,
  SERIES_DAY_FREQ_ERROR,
  SERIES_DAYS_ERROR,
  SERIES_EDIT_FAILED,
  SERIES_FIXED_ERROR,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
  updateSeriesDaySchema,
  updateSeriesOccurrencesSchema,
  type SeriesOccurrenceFields,
} from '@/lib/schemas/event-bulk'
import { SERIES_SLOT_CLASH_ERROR } from '@/lib/schemas/series'
import { BASE_SLOT, type DayVariant } from '@/lib/schemas/series-variants'
import { visibilitySchema } from '@/lib/schemas/visibility'
import {
  DEFAULT_TIME_ZONE,
  MINUTES_PER_HOUR,
  localDayKeys,
  localWeekday,
  slotEnd,
  wallClockToUtc,
  zonedWallClock,
} from '@/lib/series-generation'
import { shiftSeriesRule, shiftVariantRule } from '@/lib/series-rule-shift'
import {
  daySlots,
  slotClash,
  titleDropped,
  variantAt,
  type StartAndLength,
} from '@/lib/series-slots'
import {
  isStricter,
  loosensSharing,
  sharingCut,
  stricterOf,
  type Sharing,
  type SharingCut,
} from '@/lib/sharing-strictness'
import { timeChangedSince, type TimeChangedElsewhere } from '@/lib/time-changed'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'
import { typedSlotMove, wallClockShiftSeconds } from '@/lib/wall-clock-shift'
import type { WriteOptions } from '@/server/core/events'
import {
  LIST_MERGE_RETRIES,
  WEEKDAYS,
  atWeekdaySlot,
  ofWeekdaySlot,
  mergedListMoved,
  mergeSentVariants,
  rebuildSeriesWeekday,
  ruleAsRead,
  ruleWriteHeld,
  seriesWriteFailure,
  sharingOpensAsRead,
  sharingCarries,
  type DayFill,
  type SeriesRow,
  type WeekdaySlot,
  variantsWrite,
  whileHeld,
} from '@/server/core/series'
import {
  detailsStill,
  isOneOf,
  keptBlockIds,
  withBlocksUnshared,
  withStoredShared,
} from '@/server/core/shared-blocks'
import { rearmedReminderSentAt } from '@/server/reminder-rearm'
import { heldWhere } from '@/server/core/series-keep'
import { sharingSetMark } from '@/server/core/series-merge-sharing'
import { setByHand } from '@/server/core/sharing-by-hand'
import { openedSharing, sendsOpening, withChoices } from '@/server/core/sharing-choices'
import {
  CLOCK_CHANGE_REACH_MS,
  movedOnItsDay,
  movingStarts,
  NO_TITLE_STEP,
  seriesSessions,
  startOnItsDay,
  staysOnDay,
  titleSharing,
} from '@/server/core/title-sharing'
import { linked } from '@/server/google-import/skip-slots'
import { SERIES_STAMP } from '@/server/series-stamp'
import { zoneClock, zoneInstant, type ZoneClock, type ZoneInstant } from '@/server/zone-clock'

// The "All in series" occurrence edit core (cybond-specs#37,
// docs/agents/mcp-core.md). A PLAIN module, never 'use server' and never
// client-reachable: it takes the caller's `userId` as an argument, so it must
// only be called with an id already derived from a verified identity
// (`auth()` in the wrapper in src/server/actions/event-bulk.ts). Every read
// and write is scoped to that id. tests/unit/server-core-boundary.test.ts
// enforces the boundary.

interface SeriesEdited {
  readonly data: { readonly count: number }
}
interface Failure {
  readonly error: unknown
}
export type SeriesEditResult = SeriesEdited | TimeChangedElsewhere | Failure

export { NOT_FOUND, NO_TIME }
export const NOT_IN_SERIES = 'This event is not in a series'
/** Lives in the pure schemas module so the calendar client can toast it. */
export { SERIES_EDIT_FAILED }
/** Live in the pure `src/lib/fixed-refusals.ts`, so the client can toast them (#888). */
export { FIXED_EVENT_ERROR, SERIES_FIXED }
const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60

/** The series' zone as SQL: a column's wall clock, and a wall clock's instant. */
interface ZoneSql {
  readonly clock: ZoneClock
  readonly instant: ZoneInstant
}

// The wall clock a move or a resize reads a row's `column` at (#561, #563):
// the rule's own time on the row's day, `ruleMinutes` after its midnight, when
// generation resolves that to the row's instant, else the row's own wall
// clock. They part only where generation put a skipped rule time: a 02:30
// rule's row on a spring-forward day stands at the gap's end, 03:00, and moved
// an hour later the rule generates 03:30 there, not 04:00. A resize parts them
// where a gap moved the start back: Nuuk's 23:15 rule's row stands at 22:15,
// and resized to 90 minutes ends at Sunday 00:45, not 23:45's gap end (a start
// a gap moved forward is measured from where it landed either way, #584).
function ruleWallClock(column: Column, zone: ZoneSql, ruleMinutes: number | SQL): SQL {
  const ruleSlot = zone.instant(sql`rule_wall`, true)
  return sql`(SELECT CASE WHEN ${ruleSlot} = ${column} THEN rule_wall ELSE own_wall END
  FROM (
    SELECT own_wall, date_trunc('day', own_wall) + make_interval(mins => ${ruleMinutes}::int) AS rule_wall
    FROM (SELECT ${zone.clock(column)} AS own_wall) AS own_clock
  ) AS rule_clock)`
}

// The weekday (0 = Sunday) of `column`'s own wall clock in `zone`, an int.
function dayOfWeek(column: Column, zone: ZoneSql): SQL {
  return sql`extract(dow from ${zone.clock(column)})::int`
}

// `column`'s weekday's own value (cybond-specs#46): its day variant's, where
// `own` reads one, else `base`. A plain number when no variant has one.
function onRowWeekday(
  column: Column,
  zone: ZoneSql,
  base: number,
  own: (variant: DayVariant) => number | undefined,
  variants: readonly DayVariant[],
): number | SQL {
  const named = variants.flatMap((variant) => {
    const value = own(variant)
    return value === undefined ? [] : [sql` WHEN ${variant.weekday}::int THEN ${value}::int`]
  })
  if (named.length === 0) return base
  const whens = named.reduce((all, when) => sql`${all}${when}`)
  return sql`(CASE ${dayOfWeek(column, zone)}${whens} ELSE ${base}::int END)`
}

// The minutes after midnight generation puts `column`'s weekday's slot at:
// its day variant's own start, else the series'.
function ruleMinutesOf(
  column: Column,
  zone: ZoneSql,
  startMinutes: number,
  variants: readonly DayVariant[],
): number | SQL {
  return onRowWeekday(column, zone, startMinutes, (variant) => variant.startMinutes, variants)
}

// How long, in seconds, generation makes a row's weekday's slot: its day
// variant's own length, else the series'.
function ruleSecondsOf(
  zone: ZoneSql,
  durationMin: number,
  variants: readonly DayVariant[],
): number | SQL {
  return onRowWeekday(
    events.startAt,
    zone,
    durationMin * SECONDS_PER_MINUTE,
    (variant) =>
      variant.durationMin === undefined ? undefined : variant.durationMin * SECONDS_PER_MINUTE,
    variants,
  )
}

/** What a series' rows are timed by: its own time, its others and its variants. */
type SeriesTimes = Pick<SeriesRow, 'startMinutes' | 'durationMin' | 'dayVariants' | 'slots'>

/** The variants of one time of the day (cybond-specs#58): slot 0 is the series' own. */
function variantsOf(series: SeriesTimes, slot: number): DayVariant[] {
  return series.dayVariants.filter((variant) => (variant.slot ?? BASE_SLOT) === slot)
}

/** `of` read for a row's own time (`series_slot`); the series' alone when it has no other. */
function perSlot(
  series: SeriesTimes,
  of: (time: StartAndLength, variants: readonly DayVariant[]) => number | SQL,
): number | SQL {
  const own = of(series, variantsOf(series, BASE_SLOT))
  if (series.slots.length === 0) return own
  const whens = series.slots
    .map(
      (time) => sql` WHEN ${time.slot}::int THEN ${of(time, variantsOf(series, time.slot))}::int`,
    )
    .reduce((all, when) => sql`${all}${when}`)
  return sql`(CASE ${events.seriesSlot}${whens} ELSE ${own}::int END)`
}

/** One row's time as the rule has it: its slot's on `weekday`, else the series' own. */
export function ruleTimeOf(
  series: SeriesTimes,
  weekday: number,
  seriesSlot: number,
): StartAndLength {
  const extra = series.slots.find(({ slot }) => slot === seriesSlot)
  const own = extra ?? series
  const variant = variantAt(series.dayVariants, weekday, extra?.slot ?? BASE_SLOT)
  return {
    startMinutes: variant?.startMinutes ?? own.startMinutes,
    durationMin: variant?.durationMin ?? own.durationMin,
  }
}

// A row's own length in seconds, as a plain move keeps it (#853). A row whose
// end is where generation ends its weekday's rule length from its start (#584,
// `slotEnd`) keeps that length: a spring-forward gap that swallows an end
// stores it at the gap's end, a longer wall-clock span (a 01:30 30-minute row
// ends 03:00 EDT), and moved off the gap it ends where the moved rule does.
// Any other row keeps its span on the wall clock of `zone`, from the later of
// its rule time and its own start (seconds included), or real time where its
// end reads at or before that (a repeated hour). NULL for a row with no end,
// which keeps none.
function ownLength(zone: ZoneSql, ruleMinutes: number | SQL, ruleSeconds: number | SQL): SQL {
  const ruleFrom = ruleWallClock(events.startAt, zone, ruleMinutes)
  const generatedEnd = wallClockEnd(ruleFrom, events.startAt, zone, ruleSeconds)
  const from = sql`GREATEST(${ruleFrom}, ${zone.clock(events.startAt)})`
  const wall = sql`extract(epoch from (${zone.clock(events.endAt)} - ${from}))`
  return sql`(CASE WHEN ${events.endAt} = ${generatedEnd} THEN ${ruleSeconds} WHEN ${wall} > 0 THEN ${wall} ELSE extract(epoch from (${events.endAt} - ${events.startAt})) END)::float8`
}

// `value` as a bound jsonb.
function jsonbSql(value: unknown): SQL {
  return sql`${JSON.stringify(value)}::jsonb`
}

// Whether the sent list leaves the edited session's plan as it is stored: the
// same exercise block (key order, marks and Shared ignored: that flag is not
// the plan, and has rules of its own, `sharingFill`), or none in either.
function planUntouched(sent: readonly DetailBlock[], stored: readonly DetailBlock[]): boolean {
  const planIn = (blocks: readonly DetailBlock[]) => {
    const block = findExerciseBlock(dropMarks(blocks))
    return block === null ? null : { ...block, shared: false }
  }
  return sameContent(planIn(sent), planIn(stored))
}

const sharedOff = (): SQL => sql`'{"shared": false}'::jsonb`

// `sent` with the exercise block the row holds in `column`, if any, in place of
// its own (at the end when it has none). Read from the row as the UPDATE finds
// it, so a plan a check-in moved on since is kept too. The kept block takes the
// Shared sent for it; under another id than the sent one it keeps its own, off
// where the save switched the sent one off (`offIds`). The jsonpath is strict and
// silent: a value that is no list has no block, never an error. A block whose id
// another sent block has takes a new one, and a row whose plan would not fit
// beside the sent blocks keeps the list it has, less the shares switched off:
// either merged list would read as invalid, so as empty, plan included. The
// length test counts bytes of Postgres's spaced-out text, never less than the
// characters the schema's cap counts, and every Shared at its longest, off.
function withOwnPlan(column: Column, sent: readonly DetailBlock[], offIds: readonly string[]): SQL {
  const others = sent.filter((block) => block.kind !== 'exercise')
  const planAt = sent.findIndex((block) => block.kind === 'exercise')
  const place = planAt === -1 ? others.length : planAt
  const sentPlan = sent[planAt]
  const longest = others.map((block) => ({ ...block, shared: false }))
  const room =
    others.length < MAX_DETAIL_BLOCKS
      ? MAX_DETAILS_CHARS - JSON.stringify([...longest, 0]).length
      : 0
  const shared =
    sentPlan === undefined
      ? sql`own`
      : sql`CASE WHEN own -> 'id' = ${jsonbSql(sentPlan.id)} THEN own || ${jsonbSql({ shared: sentPlan.shared })} ELSE ${
          offIds.includes(sentPlan.id) ? sql`own || ${sharedOff()}` : sql`own`
        } END`
  const whole = offIds.length === 0 ? column : orEmpty(withBlocksUnshared(column, isOneOf(offIds)))
  // One line: the tests read a statement's SQL up to its next column.
  return sql`(SELECT CASE WHEN octet_length((plan || ${sharedOff()})::text) > ${room}::int THEN ${whole} ELSE ${jsonbSql(others.slice(0, place))} || CASE WHEN plan IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(plan) END || ${jsonbSql(others.slice(place))} END FROM (SELECT CASE WHEN ${jsonbSql(others.map((block) => block.id))} @> (own -> 'id') THEN jsonb_set(own, '{id}', ${jsonbSql(randomUUID())}) ELSE own END AS plan FROM (SELECT ${shared} AS own FROM (SELECT jsonb_path_query_first(${column}, 'strict $[*] ? (@.kind == "exercise")', '{}', true) AS own) AS stored) AS flagged) AS kept)`
}

// `list`, a walk over blocks (`withBlocksUnshared`), as the empty list rather
// than null when it has none.
function orEmpty(list: SQL): SQL {
  return sql`coalesce(${list}, '[]'::jsonb)`
}

/** A details list as a write takes it: worked out here, or in SQL as the row is written. */
type BlockList = SQL | DetailBlock[]

/** What "All in series" writes of a sent details list, before each row's own Shared. */
interface SentLists {
  /** The edited row's own while it is as read, and what every other row takes. */
  readonly edited: BlockList
  readonly others: BlockList
  readonly series: BlockList
}

// A plan the person left as it is stays each row's own; one they changed goes to
// every session as sent, and the series alone marks what is new in it. The
// edited row, while it holds the list `editedDetails` that was read, takes the
// sent one itself, its marks as they were: its plan is the same, and one whose
// stored list cannot be read becomes readable again.
function sentLists(
  eventId: string,
  sent: readonly DetailBlock[] | undefined,
  offIds: readonly string[],
  editedDetails: unknown,
  seriesDetails: unknown,
): SentLists | undefined {
  if (sent === undefined) return undefined
  const stored = parseStoredDetails(editedDetails, 'event')
  if (planUntouched(sent, stored)) {
    const others = withOwnPlan(events.details, sent, offIds)
    const asRead = and(eq(events.id, eventId), sql`${events.details} = ${jsonbSql(editedDetails)}`)
    return {
      edited: sql`CASE WHEN ${asRead} THEN ${jsonbSql(markEdited(sent, stored))} ELSE ${others} END`,
      others,
      series: withOwnPlan(eventSeries.details, sent, offIds),
    }
  }
  const plain = dropMarks(sent)
  return {
    edited: plain,
    others: plain,
    series: markEdited(sent, parseStoredDetails(seriesDetails, 'series')),
  }
}

const listSql = (list: BlockList): SQL => (Array.isArray(list) ? jsonbSql(list) : list)

// The sharing in `fields` as the occurrences take it: `keepHandCuts` in SQL,
// row by row. The edited row takes what was sent. Another row a person made
// stricter by hand, against the series' own sharing `before` the save, keeps
// that part. So does one private as its series was, once a Google link names it:
// Google's own private flag is stored as that level alone (`openingCarry`,
// src/server/core/series.ts). A block that the series does not have, or whose
// list there cannot be read, stays off on a row that has it off: only the row
// can tell. A value no row can hold back from is written plain. A block the
// save did not change the Shared of (`keptIds`) keeps each row's own flag, the
// edited row's too, and that of `lists` (what the rows take of the sent list,
// `sentLists`) on a row that has no such block.
export function sharingFill(
  { visibility, locationVisible, descriptionVisible, details = [] }: SeriesOccurrenceFields,
  eventId: string,
  before: Sharing,
  keptIds: readonly string[],
  lists: SentLists | undefined,
): PgUpdateSetSource<typeof events> {
  const fill: PgUpdateSetSource<typeof events> = {}
  if (visibility !== undefined) {
    // Stricter than both, so the stricter of the two is the row's own.
    const stricterSide = stricterOf(before.visibility, visibility)
    const kept: (SQL | undefined)[] = visibilitySchema.options
      .filter((level) => isStricter(level, stricterSide))
      .map((level) => eq(events.visibility, level))
    if (before.visibility === 'private' && visibility !== 'private') {
      kept.push(and(eq(events.visibility, 'private'), linked()))
    }
    if (kept.length > 0) {
      const own = sql`CASE WHEN ${or(...kept)} THEN ${events.visibility} ELSE ${visibility} END`
      fill.visibility = onEditedRow(eventId, sql`${visibility}`, own)
    }
  }
  if (locationVisible === true && before.locationVisible) {
    fill.locationVisible = onEditedRow(eventId, sql`true`, events.locationVisible)
  }
  if (descriptionVisible === true && before.descriptionVisible) {
    fill.descriptionVisible = onEditedRow(eventId, sql`true`, events.descriptionVisible)
  }
  const wasUnshared = new Set(before.details.filter((block) => !block.shared).map(({ id }) => id))
  const offByHand = details
    .filter(({ id, shared }) => shared && !wasUnshared.has(id))
    .map(({ id }) => id)
  if (lists !== undefined && offByHand.length + keptIds.length > 0) {
    fill.details = onEditedRow(
      eventId,
      keptIds.length === 0
        ? listSql(lists.edited)
        : orEmpty(withStoredShared(listSql(lists.edited), events.details, keptIds)),
      orEmpty(withStoredShared(listSql(lists.others), events.details, keptIds, offByHand)),
    )
  } else if (lists !== undefined) {
    fill.details = lists.edited
  }
  return fill
}

// The stored blocks of one row of `userId`'s, read by the statement it stands in.
function storedBlocks(table: typeof events | typeof eventSeries, id: string, userId: string): SQL {
  return sql`(select ${table.details} from ${table} where ${eq(table.id, id)} and ${eq(table.userId, userId)})`
}

// The looser of two, part by part; of the blocks, those either one shares.
function looserOf(a: Sharing, b: Sharing): Sharing {
  const shared = [...a.details, ...b.details].filter((block) => block.shared)
  return {
    visibility: isStricter(a.visibility, b.visibility) ? b.visibility : a.visibility,
    locationVisible: a.locationVisible || b.locationVisible,
    descriptionVisible: a.descriptionVisible || b.descriptionVisible,
    details: [...new Map(shared.map((block) => [block.id, block])).values()],
  }
}

// What `fields` make stricter than `before`, null for nothing. A field that is
// not sent changes nothing.
function sentCut(before: Sharing, fields: SeriesOccurrenceFields): SharingCut | null {
  return sharingCut(before, {
    visibility: fields.visibility ?? before.visibility,
    locationVisible: fields.locationVisible ?? before.locationVisible,
    descriptionVisible: fields.descriptionVisible ?? before.descriptionVisible,
    details: fields.details ?? before.details,
  })
}

/**
 * `variants` with the blocks a save switched off (`blockIds`) switched off in
 * each weekday's own copy, so the rows generated later match the ones the save
 * reaches; `null` when no copy shares one.
 */
function variantsUnshared(
  variants: readonly DayVariant[],
  blockIds: readonly string[],
): DayVariant[] | null {
  const goesOff = (block: DetailBlock) => block.shared && blockIds.includes(block.id)
  if (!variants.some(({ details }) => details?.some(goesOff))) return null
  return variants.map((variant) =>
    variant.details === undefined
      ? variant
      : {
          ...variant,
          details: variant.details.map((block) =>
            goesOff(block) ? { ...block, shared: false } : block,
          ),
        },
  )
}

// `fields` as the occurrences take them (cybond-specs#46): on a weekday whose
// variant names its own title, description or details, the row keeps its own;
// but the `edited` time takes the title where it gives its own up
// (`titleDropped`). `sharing` is what `sharingFill` gives each row, its
// details list included.
const VARIANT_FILL_KEYS = ['title', 'description', 'details'] as const

/**
 * Text of an imported series written into its sessions: each stays known as
 * imported, one that had no mark yet too (cybond-specs#90).
 */
const importMark = (series: Pick<SeriesRow, 'importFrom'>): PgUpdateSetSource<typeof events> =>
  series.importFrom ? { importKeys: sql`coalesce(${events.importKeys}, '{}')` } : {}

/** The edited row's time, and the weekdays it gives its own title up on. */
interface EditedTime {
  readonly slot: number
  readonly renamedOn: readonly number[]
}

function occurrenceFill(
  fields: SeriesOccurrenceFields,
  clock: ZoneClock,
  series: SeriesTimes,
  sharing: PgUpdateSetSource<typeof events>,
  edited: EditedTime,
): PgUpdateSetSource<typeof events> {
  const fill: PgUpdateSetSource<typeof events> = { ...fields, ...sharing }
  for (const key of VARIANT_FILL_KEYS) {
    const value = fill[key]
    const givesUp = ({ weekday, slot = BASE_SLOT }: DayVariant): boolean =>
      key === 'title' && slot === edited.slot && edited.renamedOn.includes(weekday)
    const owners = series.dayVariants.filter(
      (variant) => variant[key] !== undefined && !givesUp(variant),
    )
    const named = key === 'title' ? series.slots.filter(({ title }) => title !== undefined) : []
    if (value === undefined || owners.length + named.length === 0) continue
    const given = Array.isArray(value) ? jsonbSql(value) : sql`${value}`
    const joined = (whens: readonly SQL[]): SQL => whens.reduce((all, when) => sql`${all}${when}`)
    // A row kept from a removed time is no other time's, so it takes them.
    if (series.slots.length === 0 && edited.slot === BASE_SLOT) {
      const whens = owners.map(({ weekday }) => sql` WHEN ${weekday}::int THEN ${events[key]}`)
      fill[key] =
        sql`CASE extract(dow from ${clock(events.startAt)})::int${joined(whens)} ELSE ${given} END`
      continue
    }
    // Several times a day (cybond-specs#58): the variant of the row's own
    // time, or that time's own title, is what keeps it. The edited time comes
    // first, so its own title keeps a row on its other weekdays alone.
    const kept = [
      ...owners.map(({ weekday, slot = BASE_SLOT }) => atWeekdaySlot(clock, { weekday, slot })),
      ...named.map(({ slot }) => eq(events.seriesSlot, slot)),
    ]
    const taken =
      key === 'title'
        ? edited.renamedOn.map((weekday) => atWeekdaySlot(clock, { weekday, slot: edited.slot }))
        : []
    const whens = [
      ...taken.map((own) => sql` WHEN ${own} THEN ${given}`),
      ...kept.map((own) => sql` WHEN ${own} THEN ${events[key]}`),
    ]
    fill[key] = sql`CASE${joined(whens)} ELSE ${given} END`
  }
  return fill
}

// A length in seconds on the wall clock of `zone` (#393); an end in a repeated
// hour can read at or before its start, which keeps real time.
export function wallLength(zone: string, start: Date, end: Date): number {
  const wall = wallClockShiftSeconds(zone, start, end)
  return wall > 0 ? wall : (end.getTime() - start.getTime()) / MS_PER_SECOND
}

// The edited row's length as a plain move compares it (#917), in seconds: its
// weekday's rule length (the variant's `durationMin`, else the series') when
// its stored end is where generation ends that length from its start, the test
// `ownLength` makes in SQL. The start is read at the rule's own time when
// generation resolves that to it, else at its own (`ruleWallClock`), and the
// end is generation's `slotEnd`. A spring-forward gap stores a swallowed end at
// the gap's end: New York's 01:30 30-minute row on 2026-03-08 is 01:30 EST to
// 03:00 EDT, 90 wall-clock minutes but 30 here, so a drag that keeps its 30 real
// minutes is a plain move. Any other row: its wall-clock span (`wallLength`).
function editedLength(
  zone: string,
  series: SeriesTimes,
  seriesSlot: number,
  start: Date,
  end: Date,
): number {
  const own = zonedWallClock(zone, start)
  const weekday = localWeekday(own.year, own.month, own.day)
  const { startMinutes: ruleMinutes, durationMin } = ruleTimeOf(series, weekday, seriesSlot)
  const hour = Math.floor(ruleMinutes / MINUTES_PER_HOUR)
  const minute = ruleMinutes % MINUTES_PER_HOUR
  const onRule =
    wallClockToUtc(zone, own.year, own.month, own.day, hour, minute, 0, 0).getTime() ===
    start.getTime()
  const generated = onRule
    ? slotEnd(zone, own, hour, minute, durationMin, start)
    : slotEnd(zone, own, own.hour, own.minute, durationMin, start)
  return generated.getTime() === end.getTime()
    ? durationMin * SECONDS_PER_MINUTE
    : wallLength(zone, start, end)
}

// The wall clock `base` plus `secs`, a timestamp.
function shifted(base: SQL, secs: number | SQL): SQL {
  return sql`${base} + make_interval(secs => ${secs})`
}

// A start: the wall clock `base` in `zone` plus `secs`, resolved the way
// generation's `wallClockToUtc` resolves a slot.
function wallClockResolved(base: SQL, zone: ZoneSql, secs: number): SQL {
  return zone.instant(shifted(base, secs), true)
}

// An end: `secs` after `start` on the wall clock in `zone`, resolved the way
// generation's `slotEnd` resolves one. It is measured from `asked`, the start's
// wall clock as asked, or from `start`'s own wall clock when a gap moved the
// start later (#584: a start asked at the skipped 02:30 stands at 03:00 EDT, and
// 60 minutes end at 04:00, not 03:30); a start a day-ending gap moved back keeps
// `asked`. A skipped end always takes the gap's end, even when the gap ends the
// day, since an end has no day to keep (#579, generation's `endInstant`).
function wallClockEnd(asked: SQL, start: Column | SQL, zone: ZoneSql, secs: number | SQL): SQL {
  const from = sql`GREATEST(${asked}, ${zone.clock(start)})`
  return zone.instant(shifted(from, secs), false)
}

// A resized row's end after its stored `start`: the wall-clock `end` when it is
// later, else `start` plus `length` seconds of real time. Only a start stored at
// the second of a repeated hour needs it: its end reads at the first.
function endAfter(start: Column | SQL, end: SQL, length: number | SQL): SQL {
  return sql`CASE WHEN ${end} > ${start} THEN ${end} ELSE ${start} + make_interval(secs => ${length}) END`
}

// `then` on the edited row `eventId`, `otherwise` on every other target.
function onEditedRow(eventId: string, then: SQL | null, otherwise: Column | SQL): SQL {
  return sql`CASE WHEN ${eq(events.id, eventId)} THEN ${then} ELSE ${otherwise} END`
}

/**
 * Every column a time change writes. `time` takes no other key, so each one
 * has a stored value `heldOnOtherFixed` keeps on the rows it holds (#208): a
 * column added to a time change must be added here first.
 */
const HELD_KEYS = ['startAt', 'endAt', 'allDay', 'reminderSentAt'] as const
type HeldKey = (typeof HELD_KEYS)[number]
type TimeValues = Pick<PgUpdateSetSource<typeof events>, HeldKey>

/**
 * `time` with every value kept as stored on the series' fixed rows other than
 * the edited one (#208, owner ruling): in a series that is not fixed, a
 * person's `allowFixed` confirms the row they edited, never the rows fixed one
 * by one. Never used on a fixed series, which moves as a whole. The reminder
 * re-arms there only where a new lead time `lead` changes the row's own, as a
 * save with no move does (#509).
 */
function heldOnOtherFixed(
  time: TimeValues,
  eventId: string,
  lead: number | null | undefined,
): TimeValues {
  const held = and(eq(events.fixed, true), ne(events.id, eventId))
  const stored: Readonly<Record<HeldKey, Column | SQL>> = {
    startAt: events.startAt,
    endAt: events.endAt,
    allDay: events.allDay,
    reminderSentAt:
      lead === undefined
        ? events.reminderSentAt
        : rearmedReminderSentAt(events.remindMinutesBefore, lead),
  }
  const kept: TimeValues = {}
  for (const key of HELD_KEYS) {
    if (key in time) kept[key] = sql`CASE WHEN ${held} THEN ${stored[key]} ELSE ${time[key]} END`
  }
  return kept
}

// `instant` as a bound timestamptz.
function instantSql(instant: Date): SQL {
  return sql`${instant.toISOString()}::timestamptz`
}

function revalidateCalendar(): void {
  revalidatePath('/calendar')
  revalidatePath('/events')
}

/**
 * The second commit point of an "All in series" batch that refuses fixed rows
 * (`unlessFixed`), after its last event write. Each statement tests the fixed
 * condition afresh, so a row fixed or unfixed by another request between two of
 * them parts their answers. Like `ruleWriteHeld` it raises 22012 then, which
 * rolls the batch back: it passes when this transaction wrote the series row
 * and one of its `targets` with no row fixed, or neither the row nor any event.
 * A series gone since the read selects no row and passes; one with no target
 * left, its event deleted since the read, fails.
 *
 * `targets` is tested as it stands, so one the sharing carry alone had written
 * would pass too. No `unlessFixed` caller can bring that about: the MCP tools
 * send neither sharing nor blocks, so theirs is never a cut to carry.
 *
 * An edit that sets `fixed` itself would always fail here, on its own rows. No
 * `unlessFixed` caller sends it: the MCP tools have no such input.
 */
function fixedAnsweredAlike(
  seriesId: string,
  userId: string,
  targets: SQL | undefined,
  noFixedOccurrence: SQL,
): BatchItem<'pg'> {
  const written = (rows: SQL | undefined): SQL =>
    exists(
      db
        .select({ id: events.id })
        .from(events)
        .where(and(rows, sql`${events}.xmin = pg_current_xact_id()::xid`)),
    )
  const alike = sql`case when ${eventSeries}.xmin = pg_current_xact_id()::xid then ${written(targets)} and ${noFixedOccurrence} else not ${written(eq(events.userId, userId))} end`
  return db
    .select({ alike: sql<number>`1 / (${alike})::int` })
    .from(eventSeries)
    .where(and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId)))
}

/** The edited row is still there, with another list than `read`. */
function editedListMoved(eventId: string, userId: string, read: unknown): SQL {
  return exists(
    db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.id, eventId),
          eq(events.userId, userId),
          not(detailsStill(events.details, read)),
        ),
      ),
  )
}

/**
 * The commit point for the edited row's own list, which a merged save writes to
 * every session: the batch fails (22012) once it is no longer `read`, and else
 * holds the row's lock, so it stays that one until the commit. A row gone since
 * passes.
 */
function editedListHeld(eventId: string, userId: string, read: unknown): BatchItem<'pg'> {
  const locked = db
    .select({ details: events.details })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .for('update')
    .as('locked')
  // Counted in a filter: a WHERE would reach inside and lock only the rows it picks.
  const moved = sql`count(*) filter (where not ${detailsStill(locked.details, read)})`
  return db.select({ held: sql<number>`1 / (${moved} = 0)::int` }).from(locked)
}

/** What "All in series" takes beside its input: never a key of it, and never whose data it writes. */
export interface SeriesEditOptions extends WriteOptions {
  /**
   * The series the page showed the edited event in, which is the one the person
   * means. Only compared with the series the event is in now: every read and
   * write stays scoped to the caller and to the stored series.
   */
  readonly shownSeriesId?: string
}

/**
 * The answer of an "All in series" save whose series, as read, took no write.
 * Undo moves an occurrence it keeps to one of the series that were merged, so
 * one that stands in another series now is there to save again. Told only to a
 * caller that says which series it showed (`shownSeriesId`).
 */
async function goneAnswer(
  userId: string,
  eventId: string,
  seriesId: string,
  { shownSeriesId }: SeriesEditOptions,
): Promise<Failure> {
  if (shownSeriesId === undefined) return { error: NOT_FOUND }
  const [moved] = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId), ne(events.seriesId, seriesId)))
    .limit(1)
  return { error: moved ? SERIES_EDIT_FAILED : NOT_FOUND }
}

/**
 * "All in series" (cybond-specs#26 part 2): one occurrence's move, resize or
 * edit applied to it AND its series' future pending occurrences (`start_at >
 * now`, not completed), for the session user only; other series are never
 * touched, and past and completed occurrences only by stricter sharing (below).
 * A new time travels as a wall-clock shift in the series' zone (9:00 → 10:00
 * stays 10:00 across DST),
 * in ONE statement: each end is the row's wall-clock start plus shift plus a
 * length (#393, a gap row's start read at the rule's own wall clock, #561
 * moves, #563 resizes; measured from the start's own wall clock where a gap
 * moved it later, #584), each start and end resolved as generation resolves a
 * slot (ends #435, starts #555); a resize with no shift leaves each start as
 * stored, except that the edited row dropped on the other reading of a
 * fall-back's repeated hour (no wall-clock shift) lands at the instants sent,
 * its reminder re-armed (#208). The length, with or without day variants: a
 * PLAIN move (the edited row's length unchanged in whole minutes: its
 * wall-clock span, or its weekday's rule length where generation ended it,
 * #917 `editedLength`, so a
 * gap row dragged with its real length kept is plain) keeps every row its own
 * (#853, `ownLength`: its wall-clock span, seconds included, except that a row
 * whose end is where generation ends its weekday's rule length keeps that
 * length, so an end a spring-forward gap stored at the gap's end follows the
 * rule) and keeps the rule's and every variant's length; a LENGTH CHANGE gives
 * every row and the rule the edited row's new wall-clock length. `fields` are
 * written as given, to those rows and to the series row, except that a details
 * list whose exercise plan is the edited row's stored one (`planUntouched`)
 * leaves the series and every row their own plan (`withOwnPlan`), and a time change
 * moves the series' rule the same way (`shiftSeriesRule`), so occurrences
 * generated later match, and its `startsAt` and `generatedThrough` by the same
 * wall-clock shift, so no slot between the new time and the old mark is lost
 * and a later rule edit is not floored after the first occurrence. A monthly
 * or yearly series moved to another day is refused (`SERIES_DAYS_ERROR`)
 * before anything is written.
 * With day variants (cybond-specs#46) each row is read at its own weekday's
 * slot, every variant's start moves with the series' (`shiftVariantRule`), a
 * length change clears the variants' lengths, a title, description or details
 * leaves the rows of a weekday whose variant names its own, except that a title
 * reaches the edited row's own time, which gives its own title up on every
 * weekday that has the same one (`titleDropped`, cybond-specs#58), and a move is
 * refused before anything is written: to another day
 * (`SERIES_VARIANT_DAYS_ERROR`), or, the edited row staying on its day, one
 * that would take another weekday's own start, or the series', past midnight
 * (`SERIES_VARIANT_SLOT_ERROR`).
 * Sharing: the edited row and the series take what was sent, and so does every
 * other target, except for a part a person made stricter on it by hand, a block
 * it has off that the series does not have, and the level of a private one
 * linked to Google (`sharingFill`). What the save shares less than the series or
 * the edited row did also reaches the series' other rows, past and completed
 * ones included, in their sharing alone (`sharingCarries`), and a block it
 * switches off goes off in every weekday variant's own copy
 * (`variantsUnshared`). When the save names the blocks whose Shared it changed
 * (`detailsSharedChanged`), the others keep the flag each row and the series
 * have stored. The series row is written only while its stored sharing is one
 * this save may write over (`sharingOpensAsRead`), so a series made stricter
 * since the read stays so.
 * The series row's UPDATE and the occurrences' go in ONE `db.batch` (one
 * transaction: all or nothing), the series row first, so a generation sweep
 * cannot put old-time occurrences beside the moved ones (#446). A batch that
 * throws changed nothing: logged by the error's class name, `SERIES_EDIT_FAILED`.
 * Moving a fixed row needs `allowFixed` (a person confirmed it) or
 * `fields.fixed: false`, like `updateEvent`; a fixed occurrence other than the
 * edited one gets its own message. In a series that is not fixed, `allowFixed`
 * confirms the edited row alone (#208): rows fixed one by one keep their times
 * (`heldOnOtherFixed`) while the rest move. A series that is itself fixed moves
 * as a whole once confirmed. Cy never reaches this path.
 * That guard is a read before the write and only covers a move. With
 * `unlessFixed` each UPDATE is itself conditional on no row of the series
 * being fixed, whatever the change: the series row, or any occurrence,
 * whatever its status or time (a check-in can complete a fixed upcoming one).
 * The series row's UPDATE carries the same condition, so a refusal writes
 * nothing. Each statement of the batch reads afresh, so a row fixed or unfixed
 * between two of them can part their answers: `fixedAnsweredAlike` then fails
 * the batch, nothing is written, and a second try reads the row as it is now.
 * A form's list is merged over the series' and the edited row's, so it is written
 * only while both are the ones read: else nothing is written, and it is merged
 * again over the new ones, `retries` times at most.
 * With `shownSeriesId`, a save the Undo of a merge got ahead of writes nothing
 * and answers `SERIES_EDIT_FAILED`: the event is back on one of the series that
 * were merged, and the person meant all of them. An event or a series that is
 * gone, or not the caller's, stays `NOT_FOUND`.
 */
export async function updateSeriesOccurrencesFor(
  userId: string,
  input: unknown,
  options: SeriesEditOptions = {},
  retries = LIST_MERGE_RETRIES,
): Promise<SeriesEditResult> {
  const parsed = updateSeriesOccurrencesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { eventId, startAt, endAt, allDay, allowFixed, wallClockSlot } = parsed.data
  const { detailsSharedChanged: switched, detailsBase, ...sent } = parsed.data.fields ?? {}
  const [edited] = await db
    .select({
      seriesId: events.seriesId,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      seriesSlot: events.seriesSlot,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: events.details,
    })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(1)
  if (!edited) return { error: NOT_FOUND }
  // The time as the form opened over it, as in `updateEventFor`.
  const retimed = timeChangedSince(parsed.data.timeSeen, edited)
  if (retimed) return retimed
  if (edited.seriesId === null) return { error: NOT_IN_SERIES }
  const seriesId = edited.seriesId
  const { shownSeriesId } = options
  if (shownSeriesId !== undefined && shownSeriesId !== seriesId) {
    // Undo deletes the merged series; a merge leaves the one it took from.
    const [shown] = await db
      .select({ id: eventSeries.id })
      .from(eventSeries)
      .where(and(eq(eventSeries.id, shownSeriesId), eq(eventSeries.userId, userId)))
      .limit(1)
    if (!shown) return { error: SERIES_EDIT_FAILED }
  }

  const seriesWhere = and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId))
  const now = new Date()
  const [series] = await db
    .select({
      freq: eventSeries.freq,
      weekdays: eventSeries.weekdays,
      dayOfMonth: eventSeries.dayOfMonth,
      nthOrdinal: eventSeries.nthOrdinal,
      nthWeekday: eventSeries.nthWeekday,
      month: eventSeries.month,
      startMinutes: eventSeries.startMinutes,
      durationMin: eventSeries.durationMin,
      timeZone: eventSeries.timeZone,
      until: eventSeries.until,
      dayVariants: eventSeries.dayVariants,
      slots: eventSeries.slots,
      fixed: eventSeries.fixed,
      visibility: eventSeries.visibility,
      locationVisible: eventSeries.locationVisible,
      descriptionVisible: eventSeries.descriptionVisible,
      details: eventSeries.details,
      mergedIntoId: eventSeries.mergedIntoId,
      importFrom: eventSeries.importFrom,
      ...seriesSessions(seriesId, userId),
      title: eventSeries.title,
      ...(startAt === undefined
        ? {}
        : { movingStartsMs: movingStarts(seriesId, userId, now, sent.fixed === false) }),
    })
    .from(eventSeries)
    .where(seriesWhere)
    .limit(1)
  if (!series) return goneAnswer(userId, eventId, seriesId, options)
  // cybond-specs#57: a merged-away series keeps its past; changes go to the
  // merged series. Its writes below hold the rule as read, whose end a merge sets.
  if (series.mergedIntoId) return { error: SERIES_MERGED }
  // A stored name nobody knows is read as UTC, here and in the statements,
  // which are sent the zone's offsets and never its name.
  const zone = resolveViewerTimeZone(series.timeZone ?? DEFAULT_TIME_ZONE)
  const clock = zoneClock(zone)
  const zoneSql: ZoneSql = { clock, instant: zoneInstant(zone) }
  const ownsTimes = series.dayVariants.length > 0 || series.slots.length > 0
  const seriesSharing = { ...series, details: parseStoredDetails(series.details, 'series') }
  const editedSharing = { ...edited, details: parseStoredDetails(edited.details, 'event') }
  // A form's list goes over the ones stored now (`mergeSeriesDetails`).
  const typedOver =
    sent.details === undefined || detailsBase === undefined
      ? undefined
      : mergeSeriesDetails(
          sent.details,
          editedSharing.details,
          seriesSharing.details,
          detailsBase,
          switched,
        )
  if (typedOver === null) return { error: DETAILS_FULL }
  const detailsSharedChanged = typedOver?.sharedChanged ?? switched
  const fields: SeriesOccurrenceFields = typedOver ? { ...sent, details: typedOver.details } : sent
  const details = fields.details ?? []
  const keptIds = keptBlockIds(details, detailsSharedChanged)
  // `list` with the Shared of the blocks the save did not change as the series
  // has it, and as the edited row does on one the series has not. Both rows are
  // read by the statement that writes, so one unshared since the reads above
  // stays so.
  const listedWith = (list: BlockList, seriesBlocks: Column | SQL): BlockList =>
    keptIds.length === 0
      ? list
      : orEmpty(
          withStoredShared(
            withStoredShared(listSql(list), storedBlocks(events, eventId, userId), keptIds),
            seriesBlocks,
            keptIds,
          ),
        )

  const targets = and(
    eq(events.userId, userId),
    eq(events.seriesId, seriesId),
    or(eq(events.id, eventId), and(eq(events.status, 'pending'), gt(events.startAt, now))),
  )

  let time: TimeValues = {}
  let rule: PgUpdateSetSource<typeof eventSeries> = {}
  let ruleVariants: readonly DayVariant[] = series.dayVariants
  let ruleSlots = series.slots
  // The days a title step or a guard in its place tells: what the save may reach (`titleSharing`).
  let reach = { zone, now, startsMs: [series.lastStartMs, edited.startAt?.getTime() ?? null] }
  // Whether it gives a session a title, or takes one onto another day.
  let titled = fields.title !== undefined
  if (startAt !== undefined && endAt !== undefined) {
    const start = new Date(startAt)
    const end = new Date(endAt)
    // A time typed in a spring-forward gap (#616), when `start` is where the
    // series' zone generates it: the move to the typed slot itself, from the
    // edited row's weekday's slot. A gap time is never what a row shows, so it
    // is always a change.
    const typed =
      wallClockSlot === undefined || edited.startAt === null
        ? null
        : typedSlotMove(
            zone,
            ruleTimeOf(series, wallClockDay(zone, edited.startAt).weekday, edited.seriesSlot)
              .startMinutes,
            edited.startAt,
            start,
            wallClockSlot,
          )
    const changed =
      typed !== null ||
      start.getTime() !== edited.startAt?.getTime() ||
      end.getTime() !== edited.endAt?.getTime() ||
      (allDay !== undefined && allDay !== edited.allDay)
    if (changed) {
      if (edited.startAt === null) return { error: NO_TIME }
      const shift = typed?.shiftSeconds ?? wallClockShiftSeconds(zone, edited.startAt, start)
      // The new length as shown in the series' zone (#393), so every row
      // ends at the same wall-clock time on a DST night too.
      const length = typed?.lengthSeconds ?? wallLength(zone, start, end)
      const move = { shiftSeconds: shift, lengthSeconds: length }
      const shiftMs = shift * MS_PER_SECOND
      reach = {
        ...reach,
        startsMs: [
          ...reach.startsMs,
          start.getTime(),
          (series.lastStartMs ?? start.getTime()) + shiftMs,
          now.getTime() + shiftMs - CLOCK_CHANGE_REACH_MS,
        ],
      }
      const moving = [edited.startAt.getTime(), ...(series.movingStartsMs ?? [])]
      titled ||= shift !== 0 && !moving.every((at) => staysOnDay(zone, at, shiftMs))
      // A plain move (the edited row's length unchanged in whole minutes, its
      // rule's where generation ended it, #917 `editedLength`) keeps every row
      // its own length (#853, `ownLength`: a row's seconds survive, a weekday's
      // variant may have its own) and the rule's lengths; a length change sets
      // the new one on every row and the rule. With day variants
      // (cybond-specs#46) the rule never moves to another day.
      const plainMove =
        edited.endAt !== null &&
        Math.round(
          editedLength(zone, series, edited.seriesSlot, edited.startAt, edited.endAt) /
            SECONDS_PER_MINUTE,
        ) === Math.round(length / SECONDS_PER_MINUTE)
      const rulePatch = ownsTimes
        ? shiftVariantRule(series, move, plainMove)
        : shiftSeriesRule(series, move, plainMove)
      // A monthly or yearly rule cannot follow a move to another day, nor can
      // a weekday's variant: the edited event moved to another day, or it
      // stays on its own and the shift takes another weekday's time (or the
      // series') past midnight.
      if (rulePatch === null) {
        if (!ownsTimes) return { error: SERIES_DAYS_ERROR }
        const crossed = localDayKeys(zone, [start.getTime(), edited.startAt.getTime()]).size > 1
        return { error: crossed ? SERIES_VARIANT_DAYS_ERROR : SERIES_VARIANT_SLOT_ERROR }
      }
      if (fields.fixed !== false && allowFixed !== true) {
        if (edited.fixed) return { error: FIXED_EVENT_ERROR }
        const fixedRows = await db
          .select({ id: events.id })
          .from(events)
          .where(and(targets, eq(events.fixed, true)))
          .limit(1)
        if (fixedRows.length > 0) return { error: SERIES_FIXED_ERROR }
      }
      // Each row is read at the rule's own time where generation put a skipped
      // one (#561, #563), so it lands and ends where the edited rule generates
      // it; the edited row is read at its own, so it lands where it was dropped.
      // A typed slot's shift runs from the edited row's rule time (#616), so
      // that row is read the same way as the rest and lands on the typed slot.
      // Each row's own time of its weekday (cybond-specs#58): a variant's
      // start where it names one.
      const ruleMinutes = perSlot(series, (own, variants) =>
        ruleMinutesOf(events.startAt, zoneSql, own.startMinutes, variants),
      )
      const ownVariants = variantsOf(series, BASE_SLOT)
      const ruleFrom = ruleWallClock(events.startAt, zoneSql, ruleMinutes)
      const rowLength = plainMove
        ? ownLength(
            zoneSql,
            ruleMinutes,
            perSlot(series, (own, variants) => ruleSecondsOf(zoneSql, own.durationMin, variants)),
          )
        : length
      const from =
        typed !== null
          ? ruleFrom
          : sql`CASE WHEN ${eq(events.id, eventId)} THEN ${zoneSql.clock(events.startAt)} ELSE ${ruleFrom} END`
      if (shift === 0) {
        // A plain resize never rewrites start_at: a start stored at the second
        // of a repeated hour would resolve to the first and move an hour.
        // The end is that wall clock plus the length, on the wall clock.
        // A start stored at the second of a repeated hour can read an end at
        // the first, before it: that row keeps the length as real time.
        const resized = endAfter(
          events.startAt,
          wallClockEnd(from, events.startAt, zoneSql, rowLength),
          rowLength,
        )
        // A new start instant with no wall-clock shift, e.g. dropped on the
        // other reading of a fall-back's repeated hour (#208). The rule's start
        // and every other row's start stay (ends still resized); the edited
        // row alone lands at the instants sent, as a move leaves it where it
        // was dropped, and its reminder re-arms.
        time =
          start.getTime() === edited.startAt.getTime()
            ? { endAt: resized }
            : {
                startAt: onEditedRow(
                  eventId,
                  titled ? instantSql(start) : startOnItsDay(reach, start),
                  events.startAt,
                ),
                endAt: onEditedRow(eventId, instantSql(end), resized),
                reminderSentAt: onEditedRow(
                  eventId,
                  null,
                  fields.remindMinutesBefore === undefined
                    ? events.reminderSentAt
                    : rearmedReminderSentAt(events.remindMinutesBefore, fields.remindMinutesBefore),
                ),
              }
      } else {
        const asked = shifted(from, shift)
        const newStart = zoneSql.instant(asked, true)
        time = {
          startAt: titled ? newStart : movedOnItsDay(reach, newStart),
          // Measured from the new start's own wall clock when a spring-forward
          // moved it past `asked` (#584), so it always ends after it, as
          // generation's `slotEnd` does.
          endAt: wallClockEnd(asked, newStart, zoneSql, rowLength),
          // A moved start re-arms the reminder, as moveEvents and updateEvent do.
          reminderSentAt: null,
        }
      }
      if (allDay !== undefined) time = { ...time, allDay }
      // A confirmed fixed edit moves that row alone (#208): rows fixed one by
      // one keep their times, unless this call un-fixes them all. A fixed
      // series moves as a whole once confirmed (every row of it is fixed).
      if (allowFixed === true && fields.fixed !== false && !series.fixed) {
        time = heldOnOtherFixed(time, eventId, fields.remindMinutesBefore)
      }
      if ('dayVariants' in rulePatch) {
        ruleVariants = rulePatch.dayVariants
        ruleSlots = rulePatch.slots
      }
      rule = {
        ...rulePatch,
        // The series' first start and its high-water mark move with the
        // occurrences, read and resolved the same way (#555, #561), so
        // generation picks up where they left off. Google's skipped slots follow
        // by the offset, in minutes as the rule rounds them (#474,
        // `importedSkipSlots`); a sync from Google sets it to 0.
        ...(shift !== 0
          ? {
              startsAt: wallClockResolved(
                ruleWallClock(
                  eventSeries.startsAt,
                  zoneSql,
                  ruleMinutesOf(eventSeries.startsAt, zoneSql, series.startMinutes, ownVariants),
                ),
                zoneSql,
                shift,
              ),
              generatedThrough: wallClockResolved(
                ruleWallClock(
                  eventSeries.generatedThrough,
                  zoneSql,
                  ruleMinutesOf(
                    eventSeries.generatedThrough,
                    zoneSql,
                    series.startMinutes,
                    ownVariants,
                  ),
                ),
                zoneSql,
                shift,
              ),
              importOffsetMin: sql`${eventSeries.importOffsetMin} + ${Math.round(shift / SECONDS_PER_MINUTE)}`,
            }
          : {}),
      }
    }
  }
  // A new lead time re-arms only the targets whose lead time changes (#509),
  // the test a series' reminder-only save uses (#490, `carriedOccurrenceValues`
  // in src/server/core/series.ts): one already on it keeps its stamp. SET reads
  // the row as it was, and IS DISTINCT FROM compares null and a number as
  // different. A moved start has re-armed every target above.
  const lead = fields.remindMinutesBefore
  const rearm =
    lead !== undefined && !('reminderSentAt' in time)
      ? {
          reminderSentAt: rearmedReminderSentAt(events.remindMinutesBefore, lead),
        }
      : {}

  const guarded = options.unlessFixed === true
  let writable = targets
  let seriesWritable = seriesWhere
  let noneFixed: SQL | undefined
  const alike: BatchItem<'pg'>[] = []
  if (guarded) {
    const noFixedSeries = notExists(
      db
        .select({ id: eventSeries.id })
        .from(eventSeries)
        .where(and(seriesWhere, eq(eventSeries.fixed, true))),
    )
    // Any occurrence of the series, whatever its status or time.
    const noFixedOccurrence = notExists(
      db
        .select({ id: events.id })
        .from(events)
        .where(
          and(eq(events.userId, userId), eq(events.seriesId, seriesId), eq(events.fixed, true)),
        ),
    )
    // Each row's own `fixed = false` is what a concurrent fix is re-checked
    // against; the subqueries make each statement all or nothing.
    writable = and(targets, eq(events.fixed, false), noFixedSeries, noFixedOccurrence)
    seriesWritable = and(seriesWhere, eq(eventSeries.fixed, false), noFixedOccurrence)
    noneFixed = and(eq(events.fixed, false), noFixedSeries, noFixedOccurrence)
    alike.push(fixedAnsweredAlike(seriesId, userId, targets, noFixedOccurrence))
  }
  // The blocks the save switched off, or a save that names none sent unshared.
  const offIds = details
    .filter(({ id, shared }) => !shared && !keptIds.includes(id))
    .map(({ id }) => id)
  const sentAs = sentLists(eventId, fields.details, offIds, edited.details, series.details)
  const seriesBlocks = storedBlocks(eventSeries, seriesId, userId)
  const lists = sentAs && {
    edited: listedWith(sentAs.edited, seriesBlocks),
    others: listedWith(sentAs.others, seriesBlocks),
    series: listedWith(sentAs.series, eventSeries.details),
  }
  // What this save shares less than the series or the edited row did.
  const cut = sentCut(looserOf(seriesSharing, editedSharing), {
    ...fields,
    ...(fields.details === undefined
      ? {}
      : { details: fields.details.filter(({ id }) => !keptIds.includes(id)) }),
  })
  // A new title reaches the edited row's time even where it has one of its own
  // (cybond-specs#58), so the row the person renamed takes the name.
  const dropped =
    fields.title === undefined || edited.startAt === null
      ? null
      : titleDropped(
          { ...series, slots: ruleSlots, dayVariants: ruleVariants },
          {
            weekday: wallClockDay(zone, edited.startAt).weekday,
            slot: edited.seriesSlot,
          },
        )
  // Over the variants a new time, length or title has already rewritten.
  const newVariants = dropped?.dayVariants ?? ruleVariants
  const unshared = cut === null ? null : variantsUnshared(newVariants, cut.blockIds)
  const variantsOut = variantsWrite(
    series.dayVariants,
    unshared ?? (newVariants === series.dayVariants ? undefined : newVariants),
  )
  // The rule as read, the sharing where this save opens it, and the list a merged
  // one was worked out over: the rows below are compared with the series as read.
  const sharingHeld = sharingOpensAsRead(series, fields, detailsSharedChanged)
  const merging = typedOver !== undefined
  const seriesAsRead = whileHeld(ruleAsRead(series, variantsOut.planDays), [
    ...sharingHeld,
    ...(merging ? [detailsStill(eventSeries.details, series.details)] : []),
  ])
  const editedHeld = merging ? [editedListHeld(eventId, userId, edited.details)] : []
  const loosening = { ...fields, ...(detailsSharedChanged && { detailsSharedChanged }) }
  const loosens = [seriesSharing, editedSharing].some((before) => loosensSharing(before, loosening))
  const keepsSharing = parsed.data.upcomingSharing !== 'share' && loosens
  const filled = {
    ...occurrenceFill(
      fields,
      clock,
      series,
      sharingFill(fields, eventId, seriesSharing, keptIds, lists),
      { slot: edited.seriesSlot, renamedOn: dropped?.weekdays ?? [] },
    ),
    ...time,
    ...rearm,
    ...importMark(series),
    updatedAt: now,
  }
  // What the save opens leaves the other sessions set by hand as they are.
  const byHand = sql`(${ne(events.id, eventId)} and ${setByHand()})`
  const heldRows = keepsSharing ? sql`(${gt(events.startAt, now)} or ${byHand})` : byHand
  const occurrenceValues = loosens ? heldWhere(filled, heldRows) : filled
  // Held back, the row the save names takes what it really opens, as any other.
  const named = keepsSharing ? {} : { named: { eventId, sent: fields } }
  const choices = sendsOpening(fields)
    ? await openedSharing(
        userId,
        { seriesId, set: occurrenceValues, rows: writable, ...named },
        now,
      )
    : null
  const occurrences =
    choices === null
      ? db.update(events).set(occurrenceValues).where(writable).returning({ id: events.id })
      : withChoices(occurrenceValues, writable, choices)
  const everyDay = cut?.blockIds.length ? [{ blockIds: cut.blockIds, weekdays: WEEKDAYS }] : []
  const seriesValues = {
    ...fields,
    ...(lists === undefined ? {} : { details: lists.series }),
    ...rule,
    ...(dropped === null ? {} : { slots: [...dropped.slots] }),
    ...variantsOut.set,
  }
  // Sharing set through a merged series is marked on its merge, last in the batch (cybond-specs#57).
  const sharingSent =
    fields.visibility !== undefined ||
    fields.locationVisible !== undefined ||
    fields.descriptionVisible !== undefined
  const marks = sharingSent ? [sharingSetMark(userId, seriesId)] : []
  const titles = titled
    ? titleSharing({ ...reach, userId, seriesId, before: series, editedId: eventId })
    : NO_TITLE_STEP
  let updated: { id: string }[]
  let refused = false
  let seriesGone = false
  try {
    if (Object.keys(seriesValues).length > 0) {
      // ONE batch (one transaction), the series row FIRST (#446): a sweep that
      // read the old row before it fails its guarded claim on the new
      // `updated_at`, and one that claimed it first has committed its rows
      // before the occurrences' UPDATE reads, so they move with the rest. The
      // row is written only while it holds the rule as read (#851), and
      // `ruleWriteHeld` fails the batch before the occurrences' UPDATE when a
      // rule edited since then refused it.
      // `titleSharing` stands on both sides of every write to the rows.
      const [written, standing, ...rest] = await db.batch([
        db
          .update(eventSeries)
          .set({ ...seriesValues, updatedAt: SERIES_STAMP })
          .where(and(seriesWritable, seriesAsRead))
          .returning({ id: eventSeries.id }),
        // A row the fixed condition refused still holds the rule as read.
        ruleWriteHeld(seriesId, userId, guarded ? seriesAsRead : undefined),
        ...editedHeld,
        ...titles.before,
        occurrences,
        // The cut reaches every other row too, past and completed ones included.
        // It goes after the targets' UPDATE, which leaves none of them looser, so
        // it finds the rest. The order is not load-bearing: the other way round,
        // both write the same rows the same values. A block is unshared on every
        // weekday that has it, one with its own blocks too.
        ...(cut === null
          ? []
          : sharingCarries(
              seriesId,
              userId,
              { ...cut, blocks: everyDay, mergedBlocks: everyDay },
              clock,
              now,
              noneFixed,
            )),
        ...titles.after,
        ...alike,
        ...marks,
      ])
      updated = rest[editedHeld.length + titles.before.length] as { id: string }[]
      seriesGone = standing.length === 0
      // Past both commit points, only the fixed condition leaves the row as it was.
      refused = guarded && written.length === 0
    } else {
      updated = await occurrences
      // The edited row is always a target: with none written, it or its series went.
      if (!guarded && updated.length === 0) return goneAnswer(userId, eventId, seriesId, options)
      if (guarded && updated.length === 0) {
        // A target still there means the condition refused. With none left, the
        // edited row went since the read, or the series did: each answers as
        // the batch does then.
        const [still] = await db.select({ id: events.id }).from(events).where(targets).limit(1)
        if (!still) {
          const [standing] = await db
            .select({ id: eventSeries.id })
            .from(eventSeries)
            .where(and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId)))
            .limit(1)
          return { error: standing ? SERIES_EDIT_FAILED : NOT_FOUND }
        }
        refused = true
      }
    }
  } catch (err) {
    const failure = seriesWriteFailure(err)
    const again =
      merging &&
      retries > 0 &&
      failure.ruleChanged &&
      (await mergedListMoved(
        userId,
        seriesId,
        [ruleAsRead(series, variantsOut.planDays), ...sharingHeld],
        or(
          not(detailsStill(eventSeries.details, series.details)),
          editedListMoved(eventId, userId, edited.details),
        )!,
      ))
    if (again) return updateSeriesOccurrencesFor(userId, input, options, retries - 1)
    logger.error({ userId, seriesId, ...failure }, 'All in series update failed')
    return { error: SERIES_EDIT_FAILED }
  }
  // The series went after the read, and its events with it: deleted, or taken
  // back by the Undo of its merge (cybond-specs#57). Nothing was written.
  if (seriesGone) return goneAnswer(userId, eventId, seriesId, options)
  if (refused) return { error: FIXED_EVENT_ERROR }

  revalidateCalendar()
  logger.info({ userId, seriesId, count: updated.length }, 'Series occurrences updated')
  return { data: { count: updated.length } }
}

interface SeriesDayEdited {
  readonly data: { readonly weekday: number }
}
export type SeriesDayResult = SeriesDayEdited | TimeChangedElsewhere | Failure

/** What an "Every <Weekday>" edit asks of that weekday's variant. */
interface VariantChange extends DayFill {
  readonly startMinutes?: number
  readonly durationMin?: number
}

/** The keys an "Every <Weekday>" edit sets on, or drops from, a weekday's variant. */
const VARIANT_KEYS = ['title', 'description', 'startMinutes', 'durationMin'] as const
type VariantKey = (typeof VARIANT_KEYS)[number]

/** Sets `key` on `variant` to `value`, or drops it when `value` is the series' own; `undefined` leaves it. */
function setOrDrop<K extends VariantKey>(
  variant: DayVariant,
  key: K,
  value: DayVariant[K],
  base: DayVariant[K],
): void {
  if (value === undefined) return
  if (value === base) delete variant[key]
  else variant[key] = value
}

/**
 * The variant of one weekday's time with `change` written over the stored one.
 * A value the time itself has (its slot's, else the series') is no variant: the
 * key goes, so the weekday follows it again (a later rename reaches it).
 */
function editedVariant(
  series: SeriesRow,
  { weekday, slot }: WeekdaySlot,
  change: VariantChange,
): DayVariant {
  const own = series.slots.find((entry) => entry.slot === slot) ?? series
  const base: Pick<DayVariant, VariantKey> = {
    title: own.title ?? series.title,
    description: series.description ?? null,
    startMinutes: own.startMinutes,
    durationMin: own.durationMin,
  }
  const variant: DayVariant = {
    ...variantAt(series.dayVariants, weekday, slot),
    weekday,
    ...(slot === BASE_SLOT ? {} : { slot }),
  }
  for (const key of VARIANT_KEYS) setOrDrop(variant, key, change[key], base[key])
  return variant
}

/** The stored list with `variant` in its weekday and slot's place; one that changes nothing goes. */
function withVariant(variants: readonly DayVariant[], variant: DayVariant): DayVariant[] {
  return mergeSentVariants(variants, [variant])
}

export interface WallClockDay {
  readonly weekday: number
  readonly minutes: number
}

/** The weekday (0 = Sunday) and minutes after midnight of `instant` on the wall clock of `zone`. */
export function wallClockDay(zone: string, instant: Date): WallClockDay {
  const wc = zonedWallClock(zone, instant)
  return {
    weekday: localWeekday(wc.year, wc.month, wc.day),
    minutes: wc.hour * MINUTES_PER_HOUR + wc.minute,
  }
}

/**
 * "Every <Weekday>" (cybond-specs#46): one occurrence's edit applied to the
 * occurrences of its weekday alone, at its own time of that day when the series
 * has several (its `series_slot`, cybond-specs#58), read on the wall clock of the series' zone
 * (UTC when it has none), and stored as that weekday's variant so occurrences
 * generated later match. Only a weekly or daily series has a weekday of its
 * own (`SERIES_DAY_FREQ_ERROR`), and the event must stand on one of its days
 * (`NOT_ON_SERIES_DAY`). A new start another time of that day already has is
 * refused (`SERIES_SLOT_CLASH_ERROR`).
 *
 * A title or description alone is a fill: ONE `db.batch`, the series row first
 * with `SERIES_STAMP` (#446), then the edited row and the weekday's future
 * pending rows, as "All in series" writes fields: a fixed or linked row takes
 * a new title too, since a fill moves nothing. Past and completed rows other
 * than the edited one are untouched.
 *
 * A new start or end is a time change: it stays on the edited row's local date
 * (`SERIES_DAY_CROSSING_ERROR`), it needs `allowFixed` on a fixed series
 * (`SERIES_FIXED`) or a fixed event (`FIXED_EVENT_ERROR`), and it rebuilds that
 * weekday alone (`rebuildSeriesWeekday`, the weekday-scoped rule edit), a
 * title or description in the same batch. The rebuild keeps what any rule edit
 * keeps: rows fixed on their own, linked or checked in stay at their time. A
 * `wallClockSlot` the new start stands for (#616) is stored as the weekday's
 * time. The stored times with no title or description write nothing.
 */
export async function updateSeriesDayFor(userId: string, input: unknown): Promise<SeriesDayResult> {
  const parsed = updateSeriesDaySchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { eventId, title, description, startAt, endAt, wallClockSlot, allowFixed } = parsed.data
  const { replaceEditedPlans } = parsed.data

  const [edited] = await db
    .select({
      seriesId: events.seriesId,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      seriesSlot: events.seriesSlot,
    })
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(1)
  if (!edited) return { error: NOT_FOUND }
  // The time as the form opened over it, as in `updateEventFor`.
  const retimed = timeChangedSince(parsed.data.timeSeen, edited)
  if (retimed) return retimed
  if (edited.seriesId === null) return { error: NOT_IN_SERIES }
  const seriesId = edited.seriesId

  const seriesWhere = and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId))
  const [series] = await db
    .select({ ...getTableColumns(eventSeries), ...seriesSessions(seriesId, userId) })
    .from(eventSeries)
    .where(seriesWhere)
    .limit(1)
  if (!series) return { error: NOT_FOUND }
  // cybond-specs#57, as in `updateSeriesOccurrencesFor`.
  if (series.mergedIntoId) return { error: SERIES_MERGED }
  if (series.freq !== 'weekly' && series.freq !== 'daily') return { error: SERIES_DAY_FREQ_ERROR }
  if (edited.startAt === null) return { error: NO_TIME }

  const zone = resolveViewerTimeZone(series.timeZone ?? DEFAULT_TIME_ZONE)
  const { weekday } = wallClockDay(zone, edited.startAt)
  if (series.freq === 'weekly' && !(series.weekdays ?? []).includes(weekday)) {
    return { error: NOT_ON_SERIES_DAY }
  }
  // The edited row's own time of that day (cybond-specs#58). A row kept from a
  // time the series no longer has that day stands for no occurrence of it.
  const at: WeekdaySlot = { weekday, slot: edited.seriesSlot }
  const time = daySlots(series, weekday).find(({ slot }) => slot === at.slot)
  if (time === undefined) return { error: NOT_ON_SERIES_DAY }

  const fill: DayFill = {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  }
  const start = startAt === undefined ? null : new Date(startAt)
  const end = endAt === undefined ? null : new Date(endAt)
  // A time typed in a spring-forward gap (#616), when `start` is where the
  // series' zone generates it: the typed slot itself, always a change, as
  // "All in series" reads it.
  const slotMinutes = time.startMinutes
  const typedSlot =
    wallClockSlot !== undefined &&
    start !== null &&
    typedSlotMove(zone, slotMinutes, edited.startAt, start, wallClockSlot) !== null
      ? wallClockSlot
      : null
  const timeChanged =
    start !== null &&
    end !== null &&
    (typedSlot !== null ||
      start.getTime() !== edited.startAt.getTime() ||
      end.getTime() !== edited.endAt?.getTime())
  // The stored times and nothing else: nothing to write.
  if (!timeChanged && Object.keys(fill).length === 0) return { data: { weekday } }

  if (start !== null && end !== null && timeChanged) {
    // The new start keeps the edited row's local date, not only its weekday:
    // a row moved to another week's Monday would stand beside that Monday's own.
    const moved = wallClockDay(zone, start)
    if (localDayKeys(zone, [start.getTime(), edited.startAt.getTime()]).size > 1) {
      return { error: SERIES_DAY_CROSSING_ERROR }
    }
    if (allowFixed !== true && series.fixed) return { error: SERIES_FIXED }
    if (allowFixed !== true && edited.fixed) return { error: FIXED_EVENT_ERROR }
    // The new length as shown in the series' zone (#393).
    const length = wallLength(zone, start, end)
    const variant = editedVariant(series, at, {
      ...fill,
      startMinutes: typedSlot?.startMinutes ?? moved.minutes,
      durationMin: typedSlot?.durationMin ?? Math.ceil(length / SECONDS_PER_MINUTE),
    })
    const dayVariants = withVariant(series.dayVariants, variant)
    if (slotClash({ ...series, dayVariants }) !== null) return { error: SERIES_SLOT_CLASH_ERROR }
    const rebuilt = await rebuildSeriesWeekday(userId, series, {
      ...at,
      dayVariants,
      fill,
      edited: { id: eventId, startAt: start, endAt: end },
      replaceEditedPlans,
    })
    if ('error' in rebuilt) return rebuilt
  } else {
    const written = variantsWrite(
      series.dayVariants,
      withVariant(series.dayVariants, editedVariant(series, at, fill)),
    )
    const now = new Date()
    const targets = and(
      eq(events.userId, userId),
      eq(events.seriesId, seriesId),
      or(
        eq(events.id, eventId),
        and(
          eq(events.status, 'pending'),
          gt(events.startAt, now),
          // A session moved there from another weekday is not one of its own.
          ofWeekdaySlot(zoneClock(zone), at),
        ),
      ),
    )
    const titles =
      title === undefined
        ? NO_TITLE_STEP
        : titleSharing({
            userId,
            seriesId,
            before: series,
            zone,
            now,
            startsMs: [series.lastStartMs, edited.startAt.getTime()],
            editedId: eventId,
          })
    try {
      // ONE batch, the series row FIRST (#446): a sweep that read the old row
      // fails its guarded claim, and one that claimed it first has committed
      // its rows before the occurrences' UPDATE reads, so they take the fill.
      // Written only while it holds the rule as read (#851): `ruleWriteHeld`
      // fails the batch before the fill when another edit changed it.
      const [named] = await db.batch([
        db
          .update(eventSeries)
          .set({ ...written.set, updatedAt: SERIES_STAMP })
          .where(and(seriesWhere, ruleAsRead(series, written.planDays)))
          .returning({ id: eventSeries.id }),
        ruleWriteHeld(seriesId, userId),
        ...titles.before,
        db
          .update(events)
          .set({ ...fill, ...importMark(series), updatedAt: now })
          .where(targets)
          .returning({ id: events.id }),
        ...titles.after,
      ])
      // Gone since the read: its delete took or unlinked its rows, so nothing changed.
      if (named.length === 0) return { error: NOT_FOUND }
    } catch (err) {
      logger.error({ userId, seriesId, ...seriesWriteFailure(err) }, 'Series day update failed')
      return { error: SERIES_EDIT_FAILED }
    }
  }

  revalidateCalendar()
  logger.info({ userId, seriesId, weekday, timeChanged }, 'Series day updated')
  return { data: { weekday } }
}
