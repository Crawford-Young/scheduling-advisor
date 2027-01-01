import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/db'
import { events, eventSeries, calendarPrefs } from '@/db/schema'
import {
  and,
  asc,
  count,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'
import type { Column, SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { keepStoredShared } from '@/lib/changed-sharing'
import { sqlStateOf, unwrapQueryError } from '@/lib/db-errors'
import { dropMarks, markEdited, sameContent } from '@/lib/edited-marks'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import {
  createDaySeriesSchema,
  createSeriesSchema,
  updateSeriesSchema,
  deleteSeriesSchema,
  keptFixedOccurrencesSchema,
  type CreateSeries,
  type UpdateSeries,
} from '@/lib/schemas/series'
import { SERIES_FIXED } from '@/lib/fixed-refusals'
import { mergeDetails } from '@/lib/details-merge'
import {
  NOT_FOUND,
  SERIES_CHANGED,
  SERIES_MERGED,
  SERIES_SLOTS_IMPORTED,
  SERIES_TIMES_CHANGED,
  fixedSessionInTheWay,
  DETAILS_FULL,
} from '@/lib/refusals'
import {
  findExerciseBlock,
  parseStoredDetails,
  storedBlockShares,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import {
  OCCURRENCES_UPDATE_ERROR,
  SERIES_DELETE_FAILED,
  SERIES_PARTLY_DELETED,
} from '@/lib/schemas/event-bulk'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import {
  BASE_SLOT,
  type DayVariant,
  type SentDayVariant,
  type SeriesSlot,
} from '@/lib/schemas/series-variants'
import { visibilitySchema, type Visibility } from '@/lib/schemas/visibility'
import {
  DEFAULT_TIME_ZONE,
  localDayKeys,
  localWeekday,
  onStoredSlot,
  createWindow,
  ruleEditWindow,
  stampBegun,
  skippedDays,
  zonedWallClock,
  type GenerationWindow,
  type KeptSlotStart,
} from '@/lib/series-generation'
import { SHARING_FIELDS } from '@/lib/series-merge'
import {
  applyChoices,
  levelOf,
  type SessionSharingChoice,
  type SharingLevel,
} from '@/lib/session-sharing'
import { ruleDaysOf } from '@/lib/series-pattern-words'
import {
  daySlots,
  nextSlotNumber,
  ownsAField,
  ruleWeekdays,
  slotRunsOn,
  timesOnRuleDays,
  variantAt,
  type SlotRule,
} from '@/lib/series-slots'
import {
  isStricter,
  keepHandCuts,
  LOOSEST_FIRST,
  noLooserThan,
  sharingCut,
  showsDetails,
  type SharedParts,
  type Sharing,
  type SharingCut,
} from '@/lib/sharing-strictness'
import { hasCheckIn, noCheckIn } from '@/server/check-in-kept'
import type { WriteOptions } from '@/server/core/events'
import {
  blocksSql,
  detailsStill,
  isOneOf,
  keptBlockIds,
  withBlocksShared,
  withBlocksUnshared,
  withoutSteppedDetails,
  withoutSteppedDoses,
  withStoredShared,
  withStoredVariantDetails,
  withoutSteppedVariants,
  variantsSql,
} from '@/server/core/shared-blocks'
import { notSetByHand, setByHand } from '@/server/core/sharing-by-hand'
import { openedSharing, withChoices, type ChoiceWrites } from '@/server/core/sharing-choices'
import { createSharingFor } from '@/server/duplicate-sharing'
import { planSeriesGeneration, type GenerationOptions } from '@/server/generation'
import { isImportedSeries } from '@/server/google-import/links'
import { listAgain } from '@/server/google-import/merge-links'
import { chunks } from '@/server/guarded-generation'
import { lockPerson } from '@/server/person-lock'
import { seriesFamilyOf } from '@/server/queries/series-family'
import {
  countedSessions,
  sharingChoicesOf,
  storedSessionsOf,
  storeReadDates,
} from '@/server/sharing-choice-rows'
import {
  importedAllDaySpans,
  importedFixedRows,
  importedSkipSlots,
  linked,
  linkedStartsAfter,
  notLinked,
} from '@/server/google-import/skip-slots'
import { rearmedReminderSentAt } from '@/server/reminder-rearm'
import { carryEditedPlans, reachingOwnPlans } from '@/server/core/edited-plans'
import { keepRemindedRows, rewrittenRow } from '@/server/reminder-rows'
import { addedAtDelete, deleteWithAdded } from '@/server/core/series-added-delete'
import {
  anySession,
  keepUpcomingSharing,
  reachingMoved,
  sessionsHandedOn,
  type KeepRequest,
} from '@/server/core/series-keep'
import {
  addedSharingSet,
  sharingSetMark,
  addedToSeries,
  writtenHere,
} from '@/server/core/series-merge-sharing'
import {
  SAME_DAY_REACH_MS,
  seriesSessions,
  startOnItsDay,
  titlesDiffer,
  NO_TITLE_STEP,
  titleSharing,
  type SeriesSessions,
} from '@/server/core/title-sharing'
import { SERIES_ROW_COLUMNS, type SeriesRow as SavedSeriesRow } from '@/server/row-columns'
import { SERIES_STAMP } from '@/server/series-stamp'
import { resolveSharingFor } from '@/server/sharing-defaults'
import { zoneClock, type ZoneClock } from '@/server/zone-clock'

// The series core (cybond-specs#37, docs/agents/mcp-core.md): create, the
// Shift-drag day series, the whole-series edit and delete. A PLAIN module,
// never 'use server' and never client-reachable: every function takes the
// caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrappers in
// src/server/actions/series.ts). Validation, the fixed guard, the
// merge-then-validate step and revalidation live here, so every caller shares
// one write path. tests/unit/server-core-boundary.test.ts enforces the boundary.

export type SeriesRow = (typeof eventSeries)['$inferSelect']
/** A series as an edit reads it, with what it needs of its sessions. */
interface TimedSeries extends SeriesRow, SeriesSessions {}
/** A series row before it is written: Postgres stamps the rest (#545). */
type PlannedSeriesRow = Omit<SeriesRow, 'createdAt' | 'updatedAt'>
type SeriesInsert = (typeof eventSeries)['$inferInsert']
type EventInsert = (typeof events)['$inferInsert']
interface SeriesSaved {
  readonly data: SavedSeriesRow
}
interface SeriesDeleted {
  readonly data: {
    readonly success: boolean
    /** What became of the events added to it; left out when it had none. */
    readonly added?: { readonly kept: number; readonly deleted: number }
  }
}
interface KeptFixedCounted {
  readonly data: { readonly count: number }
}
interface Failure {
  readonly error: unknown
}
export type SeriesResult = SeriesSaved | Failure
export type DeleteSeriesResult = SeriesDeleted | Failure
export type KeptFixedCountResult = KeptFixedCounted | Failure

// `anchorStartAt - 1 minute` is the `generatedThrough` a create's generation
// starts from, so generation's strict `startAt > generatedThrough` check makes the anchor
// occurrence itself eligible — generation begins AT the anchor, not today.
const ANCHOR_GENERATED_THROUGH_OFFSET_MS = 60_000
const RULE_FLOOR_OFFSET_MS = 1
// A generation window's end is exclusive and a mark inclusive: a window capped
// at a mark ends 1 ms past it, so a slot on the mark is still planned.
const MARK_INCLUSIVE_OFFSET_MS = 1
// Sunday-first weekdays, as `extract(dow …)` and `Date#getDay()` number them.
export const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const

/** Lives in the pure `src/lib/fixed-refusals.ts`, so the client can toast it (#888). */
export { SERIES_FIXED }
/** Lives in the import-free `src/lib/refusals.ts`; the MCP write tools take it from here. */
export { SERIES_MERGED }
export const CREATE_FAILED = "Couldn't create this series. Try again."
/** Thrown, not answered: the create failed and the read of what it stored failed too. */
export const CREATE_UNCONFIRMED = 'Series create unconfirmed'

const MISSING_CONDITION = 'A series write needs its whole condition'

/**
 * Every condition at once, and never fewer (#291). drizzle's `and` answers
 * `undefined` for an empty list and drops an `undefined` member (`or` answers
 * one the same way), and `.where(undefined)` is a statement with no WHERE:
 * every row of the table. A write's condition is built here, so a missing part
 * throws before the statement exists instead of widening it.
 */
function allOf(...conditions: readonly (SQL | undefined)[]): SQL {
  const condition = conditions.includes(undefined) ? undefined : and(...conditions)
  if (condition === undefined) throw new Error(MISSING_CONDITION)
  return condition
}

/** `condition`, and every one of `held` too, when a save sends sharing. */
export function whileHeld(condition: SQL, held: readonly SQL[]): SQL {
  return held.length === 0 ? condition : allOf(condition, ...held)
}

type CarriedValues = { [K in keyof EventInsert]?: EventInsert[K] | SQL }

/** A no-rule save's change that `carriedOccurrenceValues` writes onto the upcoming occurrences. */
interface CarriedChange {
  readonly fixed?: boolean
  readonly lead?: { readonly value: number | null }
}

/**
 * A no-rule save's whole change: the carried one, plus `tracked` (#798,
 * `trackedCarry`) and the variants' weekday fills read in `zone` (#887).
 */
interface OccurrenceChange extends CarriedChange {
  /** What the save answers when the rule changed between its read and its write. */
  readonly onRuleChanged: string
  readonly tracked?: boolean
  /** The day variants the save writes, when it changes them. */
  readonly dayVariants?: readonly DayVariant[]
  readonly fills: SaveFills
  readonly zone: string
  /** What must still hold of the series row: for the sharing sent, and for a merged list. */
  readonly held: readonly SQL[]
}

/**
 * What a reminder-only or fixed-only series save writes onto the upcoming
 * occurrences (#490). A new lead time clears `reminder_sent_at` only on rows
 * whose lead time `IS DISTINCT FROM` it (null and a number differ), the same
 * test the rule-edit path uses: a row already on the new lead time keeps its
 * stamp.
 */
export function carriedOccurrenceValues(now: Date, change: CarriedChange): CarriedValues {
  const carried: CarriedValues = { updatedAt: now }
  if (change.fixed !== undefined) carried.fixed = change.fixed
  if (change.lead) {
    const { value } = change.lead
    carried.remindMinutesBefore = value
    carried.reminderSentAt = rearmedReminderSentAt(events.remindMinutesBefore, value)
  }
  return carried
}

/** The occurrences of this series, or of these, that have not happened yet and are not completed. */
function futurePendingOccurrences(
  seriesId: string | readonly string[],
  userId: string,
  now: Date,
): SQL {
  return allOf(
    typeof seriesId === 'string'
      ? eq(events.seriesId, seriesId)
      : inArray(events.seriesId, [...seriesId]),
    eq(events.userId, userId),
    eq(events.status, 'pending'),
    gt(events.startAt, now),
  )
}

/**
 * The statement that carries a series' new `tracked` value to every pending
 * occurrence of it, past ones too (#798): a pending row earlier today joins or
 * leaves tonight's check-in. Completed rows keep the value they were done with.
 * Only rows still on the old value change, so an unchanged row keeps its stamp.
 */
function trackedCarry(seriesId: string, userId: string, tracked: boolean, now: Date) {
  const stillOld = allOf(
    allOf(eq(events.seriesId, seriesId), eq(events.userId, userId), eq(events.status, 'pending')),
    eq(events.tracked, !tracked),
  )
  return db.update(events).set({ tracked, updatedAt: now }).where(stillOld)
}

/**
 * The statements that carry a save's stricter sharing to every occurrence of
 * the series, past and completed ones included: each is shown by its own
 * sharing. The second reaches the ones left on the series merged into it, at
 * any depth (cybond-specs#57): they are its sessions too, and those series take
 * no save of their own. The third is the one write of a series that reaches the
 * events added to it (cybond-specs#46), or to a series merged into it, past and
 * completed ones included, and only ever stricter; the fourth marks their add, so its Undo gives none a looser sharing back. Both only when the batch
 * wrote the series row before them. `onlyWhen` is the MCP mode's own condition
 * (`unlessFixed`), for "All in series" (src/server/core/series-edit.ts). All
 * read weekdays in `zone`, the series' own: a merge takes only series of one
 * zone and none linked to Google, whose sync is the one writer of a stored
 * series' zone; no save changes it (`updateSeriesSchema` has no `timeZone`).
 */
export function sharingCarries(
  seriesId: string,
  userId: string,
  { blocks, mergedBlocks, ...cut }: SeriesCut,
  clock: ZoneClock,
  now: Date,
  onlyWhen?: SQL,
) {
  const only = onlyWhen === undefined ? [] : [onlyWhen]
  const own = eq(events.seriesId, seriesId)
  const merged = allOf(
    sql`${events.seriesId} in ${seriesFamilyOf([seriesId], userId)}`,
    ne(events.seriesId, seriesId),
  )
  const ofOwn = sharingCarry(userId, { ...cut, blocks }, clock, now, allOf(own, ...only))
  // A block cut at removed times alone is still shared on every weekday, so no merged row loses it.
  const { visibility, locationOff, descriptionOff } = cut
  const nothingOnMerged =
    visibility === null && !locationOff && !descriptionOff && mergedBlocks.length === 0
  if (nothingOnMerged) return [ofOwn] as const
  const everyDay = { ...cut, blocks: mergedBlocks }
  const saved = writtenHere(userId, seriesId)
  const addedOnes = allOf(addedToSeries(userId, seriesId), saved, ...only)
  return [
    ofOwn,
    sharingCarry(userId, everyDay, clock, now, allOf(merged, ...only)),
    sharingCarry(userId, everyDay, clock, now, addedOnes),
    addedSharingSet(userId, seriesId, saved),
  ] as const
}

/** Whether a stored list of blocks holds `id` shared. */
function blockShared(details: Column, id: string): SQL {
  return sql`${details} @> ${JSON.stringify([{ id, shared: true }])}::jsonb`
}

/** Whether it holds `id` unshared. A stored block with no `shared` key is not shared either (`sharedSchema`). */
function blockUnshared(details: Column, id: string): SQL {
  return sql`(${details} @> ${JSON.stringify([{ id }])}::jsonb and not ${blockShared(details, id)})`
}

/** Each of `blocks` with the rows of its slots that `ofDay` gives for one of its weekdays, where `holds` is true of one of its ids. */
function rowsWithBlock(
  blocks: readonly BlockCut[],
  ofDay: (weekday: number) => SQL | undefined,
  holds: (id: string) => SQL,
) {
  return blocks.map(({ blockIds, weekdays, slots }) => ({
    blockIds,
    rows: allOf(
      or(...blockIds.map(holds)),
      ...(slots === undefined
        ? []
        : 'in' in slots
          ? [inArray(events.seriesSlot, [...slots.in])]
          : [notInArray(events.seriesSlot, [...slots.notIn])]),
      ...(weekdays.length === WEEKDAYS.length ? [] : [or(...weekdays.map(ofDay))]),
    ),
  }))
}

/** The rows that have a share off which an opening switches on. */
interface UnsharedRows {
  readonly blocks: ReturnType<typeof rowsWithBlock>
  /** Each such share, its own rows. */
  readonly all: readonly SQL[]
}

/** The rows `from` finds unshared part by part, a block where `lacks` is true of its id. */
function unsharedRows(
  { locationOff, descriptionOff, blocks }: SeriesOpening['from'],
  clock: ZoneClock,
  lacks: (id: string) => SQL,
): UnsharedRows {
  const ofBlocks = rowsWithBlock(blocks, (weekday) => onWeekday(clock, weekday), lacks)
  return {
    blocks: ofBlocks,
    all: [
      ...(locationOff ? [eq(events.locationVisible, false)] : []),
      ...(descriptionOff ? [eq(events.descriptionVisible, false)] : []),
      ...ofBlocks.map(({ rows }) => rows),
    ],
  }
}

/** What an opening asks of a row: where it sat before, part by part, and whether it opens. */
interface OpeningRows {
  readonly atOldLevel: SQL | null
  readonly unshared: UnsharedRows
  readonly rows: SQL
}

/** Not a private row a Google link names: an opening leaves those whole. */
const openable = (): SQL => allOf(or(sql`${events.visibility} <> 'private'`, notLinked()))

/**
 * The rows of `upcoming` an opening reaches, as `openingCarry` opens them and
 * `countOpenedSessionsFor` (src/server/core/series-opened-count.ts) counts them:
 * never one set by hand (`notSetByHand`).
 */
function openingRows(upcoming: SQL, from: SeriesOpening['from'], clock: ZoneClock): OpeningRows {
  const atOldLevel = from.visibility === null ? null : eq(events.visibility, from.visibility)
  const unshared = unsharedRows(from, clock, (id) => blockUnshared(events.details, id))
  const toOpen = or(...(atOldLevel === null ? [] : [atOldLevel]), ...unshared.all)
  const rows = allOf(upcoming, eq(events.fixed, false), openable(), notSetByHand(), toOpen)
  return { atOldLevel, unshared, rows }
}

/** The rows a rule change may touch: never a linked one, and a fixed one with a fixed series alone. */
const unlockedIn = (series: Pick<SeriesRow, 'fixed'>): readonly SQL[] =>
  series.fixed ? [notLinked()] : [eq(events.fixed, false), notLinked()]

const levelIn = (levels: readonly Visibility[]): SQL => inArray(events.visibility, [...levels])

/**
 * The rows a rule change makes again and opens on the way: from any level
 * between the series' own and the new one, and with the series' list of blocks,
 * so a row that has no such block takes it shared. None set by hand opens.
 */
function openedAgain(
  read: SeriesRow,
  after: SharingSource,
  from: SeriesOpening['from'],
  clock: ZoneClock,
): OpeningRows {
  const between = LOOSEST_FIRST.filter(
    (level) => !isStricter(level, read.visibility) && isStricter(level, after.visibility),
  )
  const atOldLevel = from.visibility === null ? null : levelIn(between)
  const unshared = unsharedRows(from, clock, (id) => not(blockShared(events.details, id)))
  const toOpen = or(...(atOldLevel === null ? [] : [atOldLevel]), ...unshared.all)
  return {
    atOldLevel,
    unshared,
    rows: allOf(...unlockedIn(read), noCheckIn(), notSetByHand(), toOpen),
  }
}

/**
 * The upcoming rows of the series `read` that a save giving it `after`'s
 * sharing opens, or null when it opens nothing; with `changesRule`, the ones
 * its rule change makes again count too, a fixed series' own among them. Under
 * a series that shows details, a share switched on opens the rows whose own
 * level shows them. Under one that shows none it is the switch that is asked
 * about, so every row it is off on counts.
 */
export function openedUpcomingRows(
  read: SeriesRow,
  after: SharingSource,
  now: Date,
  changesRule: boolean,
): SQL | null {
  const opening = seriesOpening(read, after, read.slots)
  if (opening === null) return null
  const upcoming = futurePendingOccurrences(read.id, read.userId, now)
  const clock = zoneClock(read.timeZone ?? DEFAULT_TIME_ZONE)
  const shows = levelIn(LOOSEST_FIRST.filter(showsDetails))
  const seen = ({ atOldLevel, unshared, rows }: OpeningRows): SQL =>
    !showsDetails(after.visibility) || unshared.all.length === 0
      ? rows
      : allOf(rows, or(...(atOldLevel === null ? [] : [atOldLevel]), shows))
  const carried = seen(openingRows(upcoming, opening.from, clock))
  if (!changesRule) return carried
  return allOf(or(carried, allOf(upcoming, seen(openedAgain(read, after, opening.from, clock)))))
}

/** The rows a series' new sharing is carried to. */
interface OpeningReach {
  readonly userId: string
  readonly seriesId: string
  readonly upcoming: SQL
  /** Rows the same save takes out of the series first. */
  readonly leaving?: readonly SQL[]
  /** What the choices it stores are settled by, when the save rebuilds sessions too. */
  readonly settle?: (writes: ChoiceWrites) => ChoiceWrites
}

/**
 * The statement that carries what a save opens (a looser level, a share
 * switched on) to the series' `upcoming` rows, none of them fixed. Each part
 * is compared on the row as the statement finds it: one that sits where the
 * series sat moves with it, and one a person made stricter stays. Only the
 * rows with a part to open are written, so the others keep their stamp. A
 * private row a Google link names is left whole: Google's own private flag is
 * stored as that level alone, so it can't be told from one the row was given
 * with its series (docs/agents/google-import.md). A session it opens is no
 * longer held to a choice on that part (`openedSharing`), read here, before the
 * save's batch.
 */
async function openingCarry(
  { userId, seriesId, upcoming, leaving = [], settle }: OpeningReach,
  { from, to }: SeriesOpening,
  clock: ZoneClock,
  now: Date,
): Promise<readonly BatchItem<'pg'>[]> {
  const { locationOff, descriptionOff, blocks } = from
  const { atOldLevel, unshared, rows } = openingRows(upcoming, from, clock)
  const set: CarriedValues = {
    ...(atOldLevel === null
      ? {}
      : { visibility: sql`case when ${atOldLevel} then ${to} else ${events.visibility} end` }),
    ...(locationOff ? { locationVisible: true } : {}),
    ...(descriptionOff ? { descriptionVisible: true } : {}),
    ...(blocks.length === 0
      ? {}
      : {
          // No two of `blocks` name one time of a weekday, so at most one branch is a row's.
          details: unshared.blocks.reduce(
            (rest, { blockIds, rows }) =>
              sql`case when ${rows} then ${withBlocksShared(events.details, isOneOf(blockIds))} else ${rest} end`,
            sql`${events.details}`,
          ),
        }),
    updatedAt: now,
  }
  const staying = allOf(rows, ...leaving.map((gone) => sql`(${gone}) is not true`))
  const choices = await openedSharing(userId, { seriesId, set, rows: staying }, now)
  // In a list: a statement given back on its own would run when awaited.
  return [
    choices === null
      ? db.update(events).set(set).where(rows)
      : withChoices(set, rows, settle ? settle(choices) : choices),
  ]
}

/**
 * One UPDATE of `sharingCarries`, on the user's `rows`. It writes the sharing
 * columns alone, and only the rows still looser than `cut`, so a stricter row
 * keeps its level and its stamp. A block is matched by id, on the weekdays and
 * times its share was switched off, read on `clock`: on the rows standing on
 * such a weekday, and on those moved from one by hand.
 */
function sharingCarry(
  userId: string,
  cut: Omit<SeriesCut, 'mergedBlocks'>,
  clock: ZoneClock,
  now: Date,
  rows: SQL,
) {
  const { visibility, locationOff, descriptionOff, blocks } = cut
  const looser =
    visibility === null
      ? null
      : allOf(
          or(
            ...visibilitySchema.options
              .filter((level) => isStricter(visibility, level))
              .map((level) => eq(events.visibility, level)),
          ),
        )
  const stillShared = rowsWithBlock(
    blocks,
    (weekday) => or(onWeekday(clock, weekday), cameFrom(clock, weekday)),
    (id) => blockShared(events.details, id),
  )
  const set: CarriedValues = {
    ...(looser === null
      ? {}
      : {
          visibility: sql`case when ${looser} then ${visibility} else ${events.visibility} end`,
        }),
    ...(locationOff ? { locationVisible: false } : {}),
    ...(descriptionOff ? { descriptionVisible: false } : {}),
    ...(blocks.length === 0
      ? {}
      : {
          // A moved row can be one of two weekdays' (the one it stands on, and the one
          // it was moved from), so each block is asked of every one of `blocks`.
          details: sql`case when ${or(...stillShared.map(({ rows }) => rows))} then ${withBlocksUnshared(
            events.details,
            allOf(or(...stillShared.map(({ blockIds, rows }) => allOf(rows, isOneOf(blockIds))))),
          )} else ${events.details} end`,
        }),
    updatedAt: now,
  }
  const stillLooser = or(
    ...(looser === null ? [] : [looser]),
    ...(locationOff ? [eq(events.locationVisible, true)] : []),
    ...(descriptionOff ? [eq(events.descriptionVisible, true)] : []),
    ...stillShared.map(({ rows }) => rows),
  )
  return db
    .update(events)
    .set(set)
    .where(allOf(rows, eq(events.userId, userId), stillLooser))
}

/** A cut of `blocks` and nothing else. */
function blocksAlone(blocks: readonly BlockCut[]): Omit<SeriesCut, 'mergedBlocks'> {
  return { visibility: null, locationOff: false, descriptionOff: false, blocks }
}

/** This series' fixed occurrences, whatever their status or time. */
function fixedOccurrences(seriesId: string, userId: string): SQL {
  return allOf(eq(events.seriesId, seriesId), eq(events.userId, userId), eq(events.fixed, true))
}

/** This series' own row. */
function ownSeriesRow(seriesId: string, userId: string): SQL {
  return allOf(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId))
}

/**
 * This series' own row while it stands on its own: a series merged into
 * another (cybond-specs#57) takes no write, so a merge that lands between a
 * writer's read and its write leaves the row as the merge wrote it.
 */
function standingSeriesRow(seriesId: string, userId: string): SQL {
  return allOf(ownSeriesRow(seriesId, userId), sql`${eventSeries.mergedIntoId} is null`)
}

/**
 * The last statement of a batch whose series write changes the sharing of
 * `read` (cybond-specs#57): the mark on the merge that made it, if one did.
 * None when `values` keeps the sharing as read.
 */
function sharingMarks(
  userId: string,
  read: SeriesRow,
  values: PgUpdateSetSource<typeof eventSeries>,
): BatchItem<'pg'>[] {
  const changed = SHARING_FIELDS.some(
    (field) => values[field] !== undefined && values[field] !== read[field],
  )
  return changed ? [sharingSetMark(userId, read.id)] : []
}

/** The rule columns a series writer reads and writes back (#851). */
export type SeriesRule = Pick<
  SeriesRow,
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
  | 'dayVariants'
  | 'slots'
>

// Postgres' division_by_zero: `ruleWriteHeld` aborts the batch with it.
const RULE_CHANGED_SQLSTATE = '22012'

function sameAs<T>(column: Column, value: T | null): SQL {
  return value === null ? sql`${column} is null` : eq(column, value)
}

/**
 * The series still holds the day variants as `read`, but for the doses a
 * check-in steps in the own plan of each of `planDays`.
 */
function variantsAsRead(read: SeriesRow['dayVariants'], planDays: readonly WeekdaySlot[]): SQL {
  return planDays.length === 0
    ? eq(eventSeries.dayVariants, read)
    : sql`${withoutSteppedVariants(eventSeries.dayVariants, planDays)} = ${withoutSteppedVariants(variantsSql(read), planDays)}`
}

/**
 * The series row still holds the rule as `read` (#851): every rule column
 * compared, a NULL one by `is null`. A series writer adds it to its UPDATE's
 * WHERE, so a rule edited since the read is never written over. Never
 * `generatedThrough` or `updatedAt`: the sweep moves those alone (#446), and
 * its claim must not refuse a rule edit.
 *
 * `planDays` are the times of a weekday whose own plan the save leaves alone
 * (`variantsWrite`): a check-in may step its doses meanwhile, and nothing else
 * of it, as `seriesSharingAsRead` allows on the series' own.
 */
export function ruleAsRead(read: SeriesRule, planDays: readonly WeekdaySlot[] = []): SQL {
  return allOf(
    eq(eventSeries.freq, read.freq),
    sameAs(eventSeries.weekdays, read.weekdays),
    sameAs(eventSeries.dayOfMonth, read.dayOfMonth),
    sameAs(eventSeries.nthOrdinal, read.nthOrdinal),
    sameAs(eventSeries.nthWeekday, read.nthWeekday),
    sameAs(eventSeries.month, read.month),
    eq(eventSeries.startMinutes, read.startMinutes),
    eq(eventSeries.durationMin, read.durationMin),
    sameAs(eventSeries.timeZone, read.timeZone),
    sameAs(eventSeries.until, read.until),
    variantsAsRead(read.dayVariants, planDays),
    eq(eventSeries.slots, read.slots),
  )
}

/** The series still holds the title and description as `read`: a save's fills rest on them. */
function textAsRead(read: SeriesRow): SQL {
  return allOf(eq(eventSeries.title, read.title), sameAs(eventSeries.description, read.description))
}

/**
 * The series still holds, as `read`, every column a planned occurrence is
 * stamped with (`planSeriesGeneration`), but for its sharing and blocks
 * (`seriesSharingAsRead`), so rows a rule edit rebuilds never carry a title or
 * a `fixed` the series no longer has (#898). Beside `ruleAsRead`, which other
 * series writers use alone.
 */
function fillAsRead(read: SeriesRow): SQL {
  return allOf(
    textAsRead(read),
    sameAs(eventSeries.location, read.location),
    sameAs(eventSeries.color, read.color),
    eq(eventSeries.tracked, read.tracked),
    sameAs(eventSeries.weeklyTarget, read.weeklyTarget),
    eq(eventSeries.fixed, read.fixed),
    sameAs(eventSeries.remindMinutesBefore, read.remindMinutesBefore),
  )
}

/** How a save writes a series' day variants, and what it may find changed in them. */
export interface VariantsWrite {
  /** The times of a weekday `ruleAsRead` lets a check-in step meanwhile. */
  readonly planDays: readonly WeekdaySlot[]
  /** The SET value, or none for a save that writes no variants. */
  readonly set: { readonly dayVariants?: DayVariant[] | SQL }
}

/**
 * The write of `sent`, a save's day variants (none when it writes none), over
 * the ones it `read`. A time of a weekday (cybond-specs#58) whose blocks the save
 * leaves as they were, or drops, may have its plan stepped by a check-in
 * meanwhile; kept blocks are then written as the row holds them, so the step
 * stands. One whose blocks the save writes is held to what was read.
 */
export function variantsWrite(
  read: readonly DayVariant[],
  sent: readonly DayVariant[] | undefined,
): VariantsWrite {
  const sentOn = ({ weekday, slot }: WeekdaySlot) => variantAt(sent ?? [], weekday, slot)?.details
  const planDays = read.flatMap((variant) => {
    const { weekday, details } = variant
    const at: WeekdaySlot = { weekday, slot: slotOf(variant) }
    // Read as a check-in reads it: a list that does not parse is never stepped.
    if (findExerciseBlock(parseStoredDetails(details, 'series')) === null) return []
    const written = sentOn(at)
    return written === undefined || isDeepStrictEqual(written, details) ? [at] : []
  })
  if (sent === undefined) return { planDays, set: {} }
  const kept = planDays.filter((at) => sentOn(at) !== undefined)
  return {
    planDays,
    set: {
      dayVariants:
        kept.length === 0
          ? [...sent]
          : withStoredVariantDetails(sent, eventSeries.dayVariants, kept),
    },
  }
}

/**
 * The series row still holds the sharing as `read`, for a write that copies it
 * onto rebuilt rows or a weekday's first own blocks. Beside `ruleAsRead`, so
 * `ruleWriteHeld` fails the batch on either. A save that sends no blocks
 * (`keepsBlocks`) lets a check-in step the doses of their plan meanwhile, and
 * nothing else of it: an exercise added or removed would be missing from, or
 * left in, every session rebuilt from the older plan for good. Those sessions
 * keep the older doses until a check-in on one of them records something; the
 * ones after that one then take the series' doses (`planProgression`). A dose
 * set by hand in between can't be told from a step, so it passes the same way.
 */
function seriesSharingAsRead(read: SeriesRow, keepsBlocks = false): SQL {
  const { details } = read
  // Read as a check-in reads it: a list that does not parse is never stepped.
  const planMayStep =
    keepsBlocks && findExerciseBlock(parseStoredDetails(details, 'series')) !== null
  return allOf(
    eq(eventSeries.visibility, read.visibility),
    eq(eventSeries.locationVisible, read.locationVisible),
    eq(eventSeries.descriptionVisible, read.descriptionVisible),
    planMayStep
      ? sql`${withoutSteppedDoses(eventSeries.details)} = ${withoutSteppedDoses(blocksSql(details))}`
      : eq(eventSeries.details, details),
  )
}

/**
 * What must still hold of the series row for the sharing a save `sent` to be
 * written, so none of it opens a row further than the save meant to: a part
 * opened, only over the value `read`, and one sent as it was read or stricter,
 * never over a stricter one. A block sent shared that the series did not have
 * is written only while it holds none by that id unshared, or its list is the
 * one read (one that does not read as blocks stops no save). A block the save
 * did not change the Shared of keeps the stored flag, so it holds nothing back.
 * Beside the row's own conditions, so `ruleWriteHeld` fails the batch.
 */
export function sharingOpensAsRead(
  read: Sharing,
  { visibility, locationVisible, descriptionVisible, details = [] }: Partial<Sharing>,
  changedIds: readonly string[] | undefined,
): SQL[] {
  const levels =
    visibility === undefined
      ? []
      : isStricter(read.visibility, visibility)
        ? [read.visibility]
        : visibilitySchema.options.filter((level) => !isStricter(level, visibility))
  const kept = keptBlockIds(details, changedIds)
  const sharedIds = new Set(
    details.filter(({ id, shared }) => shared && !kept.includes(id)).map(({ id }) => id),
  )
  const readBlocks = parseStoredDetails(read.details, 'series')
  const readIds = new Set(readBlocks.map(({ id }) => id))
  const newIds = [...sharedIds].filter((id) => !readIds.has(id))
  return [
    ...(levels.length === 0 || levels.length === visibilitySchema.options.length
      ? []
      : [allOf(or(...levels.map((level) => eq(eventSeries.visibility, level))))]),
    ...(locationVisible === true ? [eq(eventSeries.locationVisible, read.locationVisible)] : []),
    ...(descriptionVisible === true
      ? [eq(eventSeries.descriptionVisible, read.descriptionVisible)]
      : []),
    ...readBlocks
      .filter(({ id }) => sharedIds.has(id))
      .map(({ id, shared }) => {
        const stored = blockShared(eventSeries.details, id)
        return shared ? stored : sql`not ${stored}`
      }),
    ...(newIds.length === 0
      ? []
      : [
          allOf(
            or(
              eq(eventSeries.details, read.details),
              and(...newIds.map((id) => not(blockUnshared(eventSeries.details, id)))),
            ),
          ),
        ]),
  ]
}

/**
 * What must still hold of the series row for each part of its sharing a save
 * `sent` closed as it was `read`. `updateSeriesFor` writes only what changed, so
 * a part opened since the read would otherwise stay open.
 */
function sharingStaysClosed(
  read: Sharing,
  { visibility, locationVisible, descriptionVisible, details = [] }: Partial<Sharing>,
  changedIds: readonly string[] | undefined,
): SQL[] {
  const kept = keptBlockIds(details, changedIds)
  const wasUnshared = new Set(
    parseStoredDetails(read.details, 'series')
      .filter(({ shared }) => !shared)
      .map(({ id }) => id),
  )
  return [
    ...(visibility === read.visibility ? [eq(eventSeries.visibility, visibility)] : []),
    ...(locationVisible === false && !read.locationVisible
      ? [eq(eventSeries.locationVisible, false)]
      : []),
    ...(descriptionVisible === false && !read.descriptionVisible
      ? [eq(eventSeries.descriptionVisible, false)]
      : []),
    ...details
      .filter(({ id, shared }) => !shared && wasUnshared.has(id) && !kept.includes(id))
      .map(({ id }) => sql`not ${blockShared(eventSeries.details, id)}`),
  ]
}

/**
 * `sharingStaysClosed` for the weekdays a save `sent`: one whose own list holds a
 * block sent closed, or that is sent without a list, needs the lists as `read`.
 * For a save that writes no variants, so a check-in may step any day's plan.
 */
function variantsStayClosed(
  read: SeriesRow,
  sent: readonly SentDayVariant[] | undefined,
  changed: UpdateSeries['dayVariantsSharedChanged'],
): SQL[] {
  const closes = sent?.some(({ weekday, slot = BASE_SLOT, details, keepDetails }) => {
    if (keepDetails) return false
    if (details === undefined) return true
    const ids = changed && (variantAt(changed, weekday, slot)?.ids ?? [])
    const kept = keptBlockIds(details, ids)
    return details.some(({ id, shared }) => !shared && !kept.includes(id))
  })
  const { planDays } = variantsWrite(read.dayVariants, undefined)
  return closes ? [variantsAsRead(read.dayVariants, planDays)] : []
}

/**
 * The commit point of a series writer's batch (#851), its statement right
 * after the series UPDATE and before any occurrence write. neon-http has no
 * interactive transaction, so no statement can read the UPDATE's rowcount;
 * this one fails the batch instead, which rolls the whole of it back: when
 * the series row still stands but this transaction did not write it (its
 * `xmin` is another's), the guarded UPDATE lost to an edit since the read, of
 * the rule or of a field the occurrences are filled from, and `1 / 0` raises
 * 22012. A series gone since the read selects no row and raises
 * nothing, so each writer's not-found path stands. `orHeld` is
 * the MCP mode's own refusal (`unlessFixed`): a series it left unwritten for
 * being fixed still holds the row as read and passes. That comparison is
 * three-valued: a rule column cleared since the read compares as unknown, and
 * `1 / null` raises nothing, so it is coalesced to false and refuses (#921).
 * `ours` alone needs no coalesce: an existing row's `xmin` is never null.
 */
export function ruleWriteHeld(seriesId: string, userId: string, orHeld?: SQL): BatchItem<'pg'> {
  const ours = sql`${eventSeries}.xmin = pg_current_xact_id()::xid`
  const held = orHeld === undefined ? ours : sql`coalesce(${ours} or ${orHeld}, false)`
  return db
    .select({ held: sql<number>`1 / (${held})::int` })
    .from(eventSeries)
    .where(ownSeriesRow(seriesId, userId))
}

interface SeriesWriteFailure {
  readonly errorName: string
  readonly ruleChanged: boolean
}

/**
 * A failed series write's log fields: the error's name only (a driver error
 * holds the statement and its bound values), and whether `ruleWriteHeld`
 * refused it because the row changed since the read (its rule, a field the
 * occurrences are filled from, #851, #898) or was merged into another,
 * `sharingAsRead` because a removed row's sharing did, `plansAsRead` because a
 * plan a person set did, or `fixedAnsweredAlike`
 * because a row was fixed or unfixed under the batch.
 */
export function seriesWriteFailure(err: unknown): SeriesWriteFailure {
  const cause = unwrapQueryError(err)
  return { errorName: errorName(cause), ruleChanged: sqlStateOf(cause) === RULE_CHANGED_SQLSTATE }
}

/**
 * What a series save that wrote nothing answers: `onRuleChanged` when it lost
 * to a rule changed since its read, else to save again. `ruleAsRead` compares
 * every rule column, so the change may be to the weekdays, the end or a
 * variant and not the times. A whole-series save asks for a reopen
 * (cybond-specs#58): the dialog that sent it still holds the old rule, and
 * sent again, a part both edits changed would go over the other one's. Only a
 * list of times sent again is sure to be refused, and only when the times are
 * what changed (`expectedSlots`).
 */
function refusedSave({ ruleChanged }: SeriesWriteFailure, onRuleChanged: string): string {
  return ruleChanged ? onRuleChanged : OCCURRENCES_UPDATE_ERROR
}

/** This series' row when it is fixed itself: the subquery of an EXISTS or NOT EXISTS. */
function fixedSeriesRow(seriesId: string, userId: string) {
  return db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(allOf(ownSeriesRow(seriesId, userId), eq(eventSeries.fixed, true)))
}

function numOrNull(value: number | null | undefined): number | null {
  return value ?? null
}

function weekdaysEqual(
  a: readonly number[] | null | undefined,
  b: readonly number[] | null | undefined,
): boolean {
  const ax = a ?? null
  const bx = b ?? null
  // Both null is equal; exactly one null differs (in practice unreachable past the freq check).
  if (ax === null || bx === null) return ax === bx
  if (ax.length !== bx.length) return false
  return ax.every((value, index) => value === bx[index])
}

function untilEqual(a: Date | null | undefined, b: Date | null | undefined): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null)
}

// The mark that makes generation begin AT `anchor` (see the offset above).
function anchorMark(anchor: Date): Date {
  return new Date(anchor.getTime() - ANCHOR_GENERATED_THROUGH_OFFSET_MS)
}

/** The slot a variant changes: the series' own unless it names another (cybond-specs#58). */
function slotOf(variant: DayVariant): number {
  return variant.slot ?? BASE_SLOT
}

function sameDaySlot(a: DayVariant, b: DayVariant): boolean {
  return a.weekday === b.weekday && slotOf(a) === slotOf(b)
}

/** The variant with its own list, when it has one, put through `change`. */
function withVariantDetails(
  variant: DayVariant,
  change: (details: readonly DetailBlock[]) => DetailBlock[],
): DayVariant {
  return variant.details === undefined ? variant : { ...variant, details: change(variant.details) }
}

interface SentPlans {
  readonly details?: DetailBlock[] | undefined
  readonly dayVariants?: SentDayVariant[] | undefined
}

interface MarkedPlans {
  readonly details?: DetailBlock[] | undefined
  readonly dayVariants?: DayVariant[] | undefined
}

/**
 * The plans a save sends, with every item a person changed marked
 * (src/lib/edited-marks.ts). The list of one time of a weekday is compared with
 * the one its sessions follow now: its own stored one, else the series'. One
 * sent with `keepDetails` takes its stored list, or none, whatever it sends.
 */
function markedPlans({ details, dayVariants }: SentPlans, current: SeriesRow): MarkedPlans {
  const against = (stored: unknown) => (sent: readonly DetailBlock[]) =>
    markEdited(sent, parseStoredDetails(stored, 'series'))
  return {
    details: details && against(current.details)(details),
    dayVariants: dayVariants?.map(({ keepDetails, details: sent, ...rest }) => {
      const own = variantAt(current.dayVariants, rest.weekday, slotOf(rest))?.details
      const kept = keepDetails ? own : sent && against(own ?? current.details)(sent)
      return kept === undefined ? rest : { ...rest, details: kept }
    }),
  }
}

/**
 * The variants a save leaves (#932): each weekday and slot the save names
 * takes its sent variant, or none when sent bare (the weekday and slot alone,
 * so its fields are the slot's own again); every other keeps its stored one.
 * The Events row's edit dialog sends only the ones the person changed, so a
 * dialog opened before another variant changed puts no old one back.
 */
export function mergeSentVariants(
  stored: readonly DayVariant[],
  sent: readonly DayVariant[] = [],
): DayVariant[] {
  return [
    ...stored.filter((variant) => !sent.some((other) => sameDaySlot(variant, other))),
    ...sent.filter(ownsAField),
  ].sort((a, b) => a.weekday - b.weekday || slotOf(a) - slotOf(b))
}

/**
 * `sent` with the stored Shared on each block of a variant's own list that
 * `changed` does not name for its weekday and slot (`keepStoredShared`). A time
 * that had no list of its own had the series' blocks.
 */
function variantsKeepingShared(
  sent: readonly DayVariant[],
  stored: { readonly dayVariants: readonly DayVariant[]; readonly details: DetailBlock[] },
  changed: NonNullable<UpdateSeries['dayVariantsSharedChanged']>,
): DayVariant[] | null {
  const kept: DayVariant[] = []
  for (const variant of sent) {
    if (variant.details === undefined) {
      kept.push(variant)
      continue
    }
    const at = [variant.weekday, slotOf(variant)] as const
    const own = variantAt(stored.dayVariants, ...at)?.details
    const before = own === undefined ? stored.details : parseStoredDetails(own, 'series')
    const { ids = [], base } = variantAt(changed, ...at) ?? {}
    const details =
      base === undefined ? variant.details : mergeDetails(variant.details, before, base, ids)
    if (details === null) return null
    kept.push({ ...variant, details: keepStoredShared(details, before, ids) })
  }
  return kept
}

/**
 * The blocks a save with no rule change writes on the series row: a block
 * `changed` does not name keeps its Shared as the row has it when it is
 * written, so a part made stricter since the read stands.
 */
function blocksKeepingShared(
  details: readonly DetailBlock[],
  changed: readonly string[] | undefined,
): DetailBlock[] | SQL {
  const kept = keptBlockIds(details, changed)
  return kept.length === 0
    ? [...details]
    : withStoredShared(blocksSql(details), eventSeries.details, kept)
}

/** A save's extra times and variants, as `mergedTimes` leaves them. */
interface MergedTimes {
  readonly slots: readonly SeriesSlot[]
  readonly dayVariants: readonly DayVariant[]
}

/**
 * The extra times and variants a save leaves. `slots`, when sent, is the whole
 * list; stored times and variants on a day the merged rule no longer runs, or
 * of a time it no longer has, are dropped rather than refusing the save
 * (cybond-specs#46, #58), and what was sent is checked as sent. A rule with no
 * weekdays (monthly, yearly) keeps none.
 */
function mergedTimes(
  current: MergedTimes,
  sent: Partial<MergedTimes>,
  days: readonly number[],
): MergedTimes {
  const { slots, dayVariants } = timesOnRuleDays(current, days, sent.slots)
  return { slots, dayVariants: mergeSentVariants(dayVariants, sent.dayVariants) }
}

/** Each time's fields in one order, an absent one undefined, so two lists compare by value. */
function comparableSlots(slots: readonly SeriesSlot[]): unknown {
  return slots.map((entry) => [
    entry.slot,
    entry.startMinutes,
    entry.durationMin,
    entry.title,
    entry.weekdays,
  ])
}

/** Whether two lists of extra times are the same, however their keys are ordered or left out. */
function sameSlots(a: readonly SeriesSlot[], b: readonly SeriesSlot[]): boolean {
  return isDeepStrictEqual(comparableSlots(a), comparableSlots(b))
}

/**
 * The sent times with every new one numbered here, never by the client
 * (cybond-specs#58): a number the series does not hold now may be one it gave
 * a time since removed, whose kept rows still carry it. A new time takes the
 * next number above every one the series holds and every one its events carry,
 * and its sent variants follow it. Two saves that number at once cannot both
 * land: each writes only while the times are as it read them (`ruleAsRead`).
 */
async function numberedTimes(
  userId: string,
  current: SeriesRow,
  sent: Partial<MergedTimes>,
): Promise<Partial<MergedTimes>> {
  const held = new Set(current.slots.map(({ slot }) => slot))
  const added = (sent.slots ?? []).filter(({ slot }) => !held.has(slot))
  if (sent.slots === undefined || added.length === 0) return sent
  const [row] = await db
    .select({ highest: max(events.seriesSlot) })
    .from(events)
    .where(allOf(eq(events.seriesId, current.id), eq(events.userId, userId)))
  const first = nextSlotNumber([...held, row?.highest ?? BASE_SLOT])
  const numbers = new Map(added.map(({ slot }, index) => [slot, first + index]))
  const numbered = <T extends { readonly slot?: number }>(entry: T): T =>
    entry.slot !== undefined && numbers.has(entry.slot)
      ? { ...entry, slot: numbers.get(entry.slot) }
      : entry
  return {
    slots: sent.slots.map(numbered).sort((a, b) => a.slot - b.slot),
    ...(sent.dayVariants && { dayVariants: sent.dayVariants.map(numbered) }),
  }
}

/** The fill fields an "Every <Weekday>" edit gives that weekday's upcoming rows (cybond-specs#46). */
export interface DayFill {
  readonly title?: string
  readonly description?: string | null
}

/** The row an "Every <Weekday>" time change edits (cybond-specs#46), with its new times. */
export interface EditedOccurrence {
  readonly id: string
  readonly startAt: Date
  readonly endAt: Date
}

/** One time of one weekday (cybond-specs#58): slot 0 is the series' own. */
export interface WeekdaySlot {
  readonly weekday: number
  readonly slot: number
}

/** One weekday's time and the fill its upcoming rows take (cybond-specs#46). */
export interface WeekdayFill extends WeekdaySlot {
  readonly fill: DayFill
}

/**
 * The series' own new title or description (#888) and the times that keep
 * their own instead: each weekday and slot whose variant or slot names that
 * field, before or after the save.
 */
interface BaseFill {
  readonly fill: DayFill
  readonly besides: readonly WeekdaySlot[]
}

/**
 * Whether a save gives a day of the rule a time it did not have. A day in
 * `import_skips` was noted when no session of it was left, so before that time
 * was there: nobody deleted its session (cybond-specs#91).
 */
function addsTime(before: readonly SeriesSlot[], after: readonly SeriesSlot[]): boolean {
  return after.some((time) => {
    const known = before.find(({ slot }) => slot === time.slot)
    return known === undefined || !isDeepStrictEqual(known.weekdays, time.weekdays)
  })
}

/** Some of a series' times of the day: the slots listed, or every slot but those. */
interface RowsOfSlots {
  readonly in: readonly number[]
}

interface RowsOfOtherSlots {
  readonly notIn: readonly number[]
}

type SlotRows = RowsOfSlots | RowsOfOtherSlots

/**
 * The blocks a save stops (or, in a `SeriesOpening`, starts) sharing, and the
 * weekdays it does so on: on `slots` alone when named (cybond-specs#58), else
 * on every time of those days.
 */
interface BlockCut {
  readonly blockIds: SharingCut['blockIds']
  readonly weekdays: readonly number[]
  readonly slots?: SlotRows
}

/** What a save makes stricter on a series, its blocks by weekday and slot (`seriesCut`). */
export interface SeriesCut extends Omit<SharingCut, 'blockIds'> {
  readonly blocks: readonly BlockCut[]
  /**
   * The same blocks for the sessions left on the series merged into this one.
   * Those stand on days this series may never have run, so each goes off on
   * every weekday this series does not still share it. Their slots are numbered
   * in their own series, so no time of the day is told apart: one a save
   * switches off at any time of a weekday goes off on all of it.
   */
  readonly mergedBlocks: readonly BlockCut[]
}

/**
 * What a save opens on a series: `from`, what going back to the old sharing
 * would make stricter (its level the old one), and `to`, the new level.
 */
interface SeriesOpening {
  readonly from: Omit<SeriesCut, 'mergedBlocks'>
  readonly to: Sharing['visibility']
}

/**
 * What a save writes onto the rows the series has: its fills onto the upcoming
 * ones, by weekday, then the series' own, its stricter sharing onto all, and
 * what it opens onto the upcoming ones.
 */
interface SaveFills {
  readonly days: readonly WeekdayFill[]
  readonly base: readonly BaseFill[]
  /**
   * Whether `days` reach the rows a check-in names: an "Every <Weekday>" edit
   * fills them, an Events-page save does not (#903).
   */
  readonly daysFillCheckedIn: boolean
  /** The sessions whose edited plan the person agreed to lose (#1152). */
  readonly replaceEditedPlans?: readonly string[] | undefined
  readonly cut: SeriesCut | null
  readonly opening: SeriesOpening | null
  /** Whether it opens the series alone, its upcoming rows keeping the sharing they have. */
  readonly keepsSharing: boolean
}

function renames({ days, base }: SaveFills): boolean {
  return [...days, ...base].some(({ fill }) => fill.title !== undefined)
}

/**
 * A rule edit that rebuilds only the times it changed: `slots`, on `weekday`
 * alone (cybond-specs#46) or, with none, on every day they run
 * (cybond-specs#58), and the row the person edited, if any, with its fill.
 */
interface ScopedEdit {
  readonly weekday?: number
  readonly slots: readonly number[]
  readonly fill?: DayFill
  readonly edited?: EditedOccurrence
}

/** "Every <Weekday>": one weekday's time moved, with the fill its rows take. */
export interface DayEdit extends WeekdayFill {
  readonly edited?: EditedOccurrence
}

/** "Every <Weekday>"'s time change as `rebuildSeriesWeekday` takes it: the variants to store too. */
export interface WeekdayRebuild extends DayEdit {
  readonly dayVariants: readonly DayVariant[]
  readonly replaceEditedPlans?: readonly string[] | undefined
}

/** One slot's start and length on one weekday, or undefined when it does not run then. */
function timeOn(series: SlotRule, weekday: number, slot: number): string | undefined {
  const entry = daySlots(series, weekday).find((candidate) => candidate.slot === slot)
  return entry && `${entry.startMinutes}/${entry.durationMin}`
}

/**
 * Every weekday and slot whose time (start and length) differs between two
 * versions of a series on the same days: a time added, removed, moved or put
 * on another weekday. A variant that names its slot's own time changes nothing.
 */
function movedTimes(before: SlotRule, after: SlotRule): WeekdaySlot[] {
  const slots = [BASE_SLOT, ...before.slots.map(slotNumber), ...after.slots.map(slotNumber)]
  return ruleWeekdays(after).flatMap((weekday) =>
    [...new Set(slots)]
      .filter((slot) => timeOn(before, weekday, slot) !== timeOn(after, weekday, slot))
      .map((slot) => ({ weekday, slot })),
  )
}

function slotNumber({ slot }: SeriesSlot): number {
  return slot
}

/**
 * The columns of `values` that differ from the row as `read`. Only these are
 * written, so an edit of another field since the read is not put back (#898).
 */
function changedColumns(read: SeriesRow, values: Partial<SeriesInsert>): Partial<SeriesInsert> {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([column, value]) => !isDeepStrictEqual(value, read[column as keyof SeriesRow]),
    ),
  )
}

/**
 * What a save that moved only these times rebuilds: one weekday's when they
 * all fall on it, else, on a series with several times a day, those times on
 * every day (cybond-specs#58). Undefined is the whole rule: a series with one
 * time a day, or a variant outside the scope that also changed, whose new
 * details would never reach its rows.
 */
function rebuildScope(
  before: SeriesRow,
  after: SlotRule,
  moved: readonly WeekdaySlot[],
): ScopedEdit | undefined {
  const [first] = moved
  if (first === undefined) return undefined
  const slots = [...new Set(moved.map(({ slot }) => slot))]
  const oneDay = moved.every(({ weekday }) => weekday === first.weekday)
  const ownTimeKept =
    before.startMinutes === after.startMinutes && before.durationMin === after.durationMin
  const severalTimes = before.slots.length > 0 || after.slots.length > 0
  const outside = (variants: readonly TimedVariant[]): TimedVariant[] =>
    variants.filter(
      ({ weekday, slot = BASE_SLOT }) =>
        !slots.includes(slot) || (oneDay && weekday !== first.weekday),
    )
  if (!isDeepStrictEqual(outside(before.dayVariants), outside(after.dayVariants))) return undefined
  if (oneDay && ownTimeKept) return { weekday: first.weekday, slots }
  return severalTimes ? { slots } : undefined
}
type TimedVariant = SlotRule['dayVariants'][number]

/** A series' title, description and variants, as a save reads them before and after. */
interface FillSource {
  readonly title: string
  readonly description?: string | null
  readonly dayVariants: readonly DayVariant[]
  readonly slots: readonly SeriesSlot[]
}

/** A title or description a time names itself, by its variant or, a title, its slot. */
function ownFill(source: FillSource, { weekday, slot }: WeekdaySlot): DayFill {
  const variant = variantAt(source.dayVariants, weekday, slot)
  const title = variant?.title ?? source.slots.find((entry) => entry.slot === slot)?.title
  return { title, description: variant?.description }
}

/**
 * What `weekday`'s upcoming rows take from a save (cybond-specs#46, #887): each
 * title or description whose variant key the save adds, changes or drops,
 * as the weekday now shows it (its variant's, else the series'), when that
 * differs from what it showed. The series' own new title or description is
 * `baseFills`'.
 */
function variantFill(before: FillSource, after: FillSource, at: WeekdaySlot): DayFill {
  const stored = ownFill(before, at)
  const edited = ownFill(after, at)
  const title = edited.title ?? after.title
  const description =
    edited.description !== undefined ? edited.description : (after.description ?? null)
  const shownDescription =
    stored.description !== undefined ? stored.description : (before.description ?? null)
  return {
    ...(edited.title !== stored.title && title !== (stored.title ?? before.title) ? { title } : {}),
    ...(edited.description !== stored.description && description !== shownDescription
      ? { description }
      : {}),
  }
}

/** Every weekday paired with the series' own slot and each of `slots`, Sunday first. */
function weekdaySlots(days: readonly number[], slots: readonly SeriesSlot[]): WeekdaySlot[] {
  const numbers = [BASE_SLOT, ...slots.map(slotNumber)]
  return WEEKDAYS.filter((weekday) => days.includes(weekday)).flatMap((weekday) =>
    [...new Set(numbers)].map((slot) => ({ weekday, slot })),
  )
}

/**
 * Every weekday and slot of the saved rule (`ruleDays`) a save gives a fill
 * (`variantFill`), Sunday first. A weekday the save drops from the rule takes
 * none (#888), nor does a time it drops: its variant goes with it, but the rows
 * it keeps there (fixed, linked, checked in) keep the title they have. A time
 * the save adds has no row to fill yet.
 */
function variantFills(
  before: FillSource,
  after: FillSource,
  ruleDays: readonly number[],
): WeekdayFill[] {
  const kept = after.slots.filter(({ slot }) => before.slots.some((entry) => entry.slot === slot))
  return weekdaySlots(ruleDays, kept).flatMap((at) => {
    const fill = variantFill(before, after, at)
    return Object.keys(fill).length > 0 ? [{ ...at, fill }] : []
  })
}

/** The weekdays and slots that name `key` themselves, before or after a save. */
function ownedTimes(before: FillSource, after: FillSource, key: keyof DayFill): WeekdaySlot[] {
  return weekdaySlots(WEEKDAYS, [...before.slots, ...after.slots]).filter(
    (at) => ownFill(before, at)[key] !== undefined || ownFill(after, at)[key] !== undefined,
  )
}

/**
 * The series' own new title or description (#888). Owner ruling: "an
 * Events-page base title/description edit fills upcoming pending rows of the
 * series, like Per day; past and checked-in rows stay unchanged. (Completed
 * rows also unchanged.)" A weekday whose variant names that field, before or
 * after the save, keeps its own (`variantFill` covers it). One fill when both
 * fields change and the same weekdays keep their own, else one each.
 */
function baseFills(before: FillSource, after: FillSource): BaseFill[] {
  const title =
    after.title === before.title
      ? []
      : [{ fill: { title: after.title }, besides: ownedTimes(before, after, 'title') }]
  const shown = after.description ?? null
  const description =
    shown === (before.description ?? null)
      ? []
      : [{ fill: { description: shown }, besides: ownedTimes(before, after, 'description') }]
  const [titled] = title
  const [described] = description
  if (titled && described && isDeepStrictEqual(titled.besides, described.besides)) {
    return [{ fill: { ...titled.fill, ...described.fill }, besides: titled.besides }]
  }
  return [...title, ...description]
}

/** A series' sharing, extra times and variants, as a save reads them before and after. */
interface SharingSource extends Omit<Sharing, 'details'> {
  readonly details: unknown
  readonly slots: readonly SeriesSlot[]
  readonly dayVariants: readonly DayVariant[]
}

/**
 * What the rows of one time of a weekday are generated with: its variant's own
 * blocks when it has them, else the series', as for a slot the series no longer has.
 */
function sharingOn(series: SharingSource, { weekday, slot }: WeekdaySlot): Sharing {
  const variant = variantAt(series.dayVariants, weekday, slot)
  return { ...series, details: parseStoredDetails(variant?.details ?? series.details, 'series') }
}

/** Stands for the rows of every slot the series no longer has, which no variant names. */
const REMOVED_SLOTS = -1

/** `slots` of the times `every` a save compares as a condition on the rows, none when it is all of them. */
function slotRows(slots: readonly number[], every: readonly number[]): Pick<BlockCut, 'slots'> {
  const others = every.filter((slot) => !slots.includes(slot))
  if (others.length === 0) return {}
  return { slots: slots.includes(REMOVED_SLOTS) ? { notIn: others } : { in: slots } }
}

/**
 * The blocks named at each time of each weekday: the weekdays of one time that
 * name the same ones together, then the times that do so on the same weekdays.
 */
function blocksByIds(
  times: readonly (WeekdaySlot & { readonly blockIds: readonly string[] })[],
  every: readonly number[],
): BlockCut[] {
  const bySlot = new Map<
    string,
    { slot: number; blockIds: readonly string[]; weekdays: number[] }
  >()
  for (const { blockIds, weekday, slot } of times) {
    if (blockIds.length === 0) continue
    const key = JSON.stringify([slot, blockIds])
    const weekdays = [...(bySlot.get(key)?.weekdays ?? []), weekday]
    bySlot.set(key, { slot, blockIds, weekdays })
  }
  const blocks = new Map<string, Omit<BlockCut, 'slots'> & { slots: number[] }>()
  for (const { slot, blockIds, weekdays } of bySlot.values()) {
    const key = JSON.stringify([blockIds, weekdays])
    blocks.set(key, { blockIds, weekdays, slots: [...(blocks.get(key)?.slots ?? []), slot] })
  }
  return [...blocks.values()].map(({ slots, ...cut }) => ({ ...cut, ...slotRows(slots, every) }))
}

/** What a save makes stricter at one time of a weekday. */
interface TimeCut extends SharingCut, WeekdaySlot {}

/** Every time of a series whose rows a save compares; `stored` is its extra ones before the save. */
function comparedSlots(stored: readonly SeriesSlot[]): readonly number[] {
  return [BASE_SLOT, ...stored.map(({ slot }) => slot), REMOVED_SLOTS]
}

/** What `after` shares less than `before` (`sharingCut`), at each of the times `every`. */
function timeCuts(
  before: SharingSource,
  after: SharingSource,
  every: readonly number[],
): TimeCut[] {
  return every.flatMap((slot) =>
    WEEKDAYS.flatMap((weekday) => {
      const at = { weekday, slot }
      const cut = sharingCut(sharingOn(before, at), sharingOn(after, at))
      return cut === null ? [] : [{ ...cut, ...at }]
    }),
  )
}

/** The ids of the blocks `sharing` shares. */
function sharedIds({ details }: Pick<Sharing, 'details'>): string[] {
  return details.filter((block) => block.shared).map(({ id }) => id)
}

/**
 * What a save makes stricter (`sharingCut`), or null for nothing. Blocks are
 * compared weekday by weekday and time by time (cybond-specs#58), as each one's
 * rows have them, so a variant's own blocks count at its own time of its weekday
 * alone, also when the save adds or drops them. One switched off in the series'
 * own list goes off at every time whose list does not still share it: a session
 * can have been given a block its weekday's list has not. `stored` is the extra
 * times the series has before the save: one it adds has no rows yet.
 */
function seriesCut(
  before: SharingSource,
  after: SharingSource,
  stored: readonly SeriesSlot[],
): SeriesCut | null {
  const every = comparedSlots(stored)
  const cuts = timeCuts(before, after, every)
  const [first] = cuts
  if (first === undefined) return null
  const cutIds = [...new Set(cuts.flatMap(({ blockIds }) => blockIds))]
  const notShared = WEEKDAYS.map((weekday) => {
    const running = [
      BASE_SLOT,
      ...after.slots.filter((entry) => slotRunsOn(entry, weekday)).map(({ slot }) => slot),
    ]
    const shared = new Set(
      running.flatMap((slot) => sharedIds(sharingOn(after, { weekday, slot }))),
    )
    const cutHere = cuts.filter((cut) => cut.weekday === weekday && cut.slot !== REMOVED_SLOTS)
    const off = new Set(cutHere.flatMap(({ blockIds }) => blockIds))
    return {
      weekday,
      slot: BASE_SLOT,
      blockIds: cutIds.filter((id) => off.has(id) || !shared.has(id)),
    }
  })
  // The rows of a time the series no longer has follow its own list.
  const offInOwn = new Set(cuts.find(({ slot }) => slot === REMOVED_SLOTS)?.blockIds)
  const offByTime = every.flatMap((slot) =>
    WEEKDAYS.map((weekday) => {
      const cutHere = cuts.find((cut) => cut.slot === slot && cut.weekday === weekday)
      const off = new Set(cutHere?.blockIds)
      const shared = new Set(sharedIds(sharingOn(after, { weekday, slot })))
      const blockIds = cutIds.filter((id) => off.has(id) || (offInOwn.has(id) && !shared.has(id)))
      return { weekday, slot, blockIds }
    }),
  )
  // The level and the two flags are the series' own: the same at every time.
  const { visibility, locationOff, descriptionOff } = first
  return {
    visibility,
    locationOff,
    descriptionOff,
    blocks: blocksByIds(offByTime, every),
    mergedBlocks: blocksByIds(notShared, [BASE_SLOT]),
  }
}

/** What a save opens, or null for nothing: a cut the other way round, at the times it is one alone. */
function seriesOpening(
  before: SharingSource,
  after: SharingSource,
  stored: readonly SeriesSlot[],
): SeriesOpening | null {
  const every = comparedSlots(stored)
  const cuts = timeCuts(after, before, every)
  const [first] = cuts
  if (first === undefined) return null
  const { visibility, locationOff, descriptionOff } = first
  const blocks = blocksByIds(cuts, every)
  return { from: { visibility, locationOff, descriptionOff, blocks }, to: after.visibility }
}

/** A row standing on a day a rule edit plans, as read before its batch. */
interface StandingRow extends Omit<Sharing, 'details'> {
  readonly id: string
  readonly seriesId: string | null
  readonly seriesSlot: number
  readonly startAt: Date | null
  readonly details: unknown
  /** Whether a Google link names it. */
  readonly linked: boolean
  /** Whether the person set its sharing (`setByHand`). */
  readonly byHand: boolean
}

/** What a stored row shares, and what else decides what it hands on (`handedOn`). */
type HandingRow = SharedParts & Pick<StandingRow, 'linked' | 'byHand'>

/** What a planned row shares, as `sharingAsRead` compares a row that moved onto its day with it. */
interface PlannedSharing {
  /** The levels stricter than its own. */
  readonly stricter: readonly Visibility[]
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  /** The ids of the blocks it shares. */
  readonly shared: readonly string[]
}

/** The rows a rule edit inserts, and what was read to plan their sharing. */
interface PlannedRows {
  readonly rows: readonly EventInsert[]
  /** What each shares without any choice, where that is not what it shares. */
  readonly bases: ReadonlyMap<EventInsert, SharingLevel>
  /** The rows on their days, whose sharing they took. */
  readonly read: readonly StandingRow[]
  /** Where every row near them stood: its start in epoch milliseconds, by id. */
  readonly stood: Readonly<Record<string, number>>
  /** What at least one of a day's shares, by the day (`localDayOf`). */
  readonly days: Readonly<Record<string, PlannedSharing>>
}

function plannedSharing(sharing: Sharing): PlannedSharing {
  const { visibility, locationVisible, descriptionVisible, details } = sharing
  return {
    stricter: visibilitySchema.options.filter((level) => isStricter(level, visibility)),
    locationVisible,
    descriptionVisible,
    shared: details.filter(({ shared }) => shared).map(({ id }) => id),
  }
}

const DAY_TIME_SEPARATOR = '#'

/** One time of one local day in `PlannedRows.days`: another time that day is another session (cybond-specs#58). */
function dayTimeKey(day: string, slot: number): string {
  return `${day}${DAY_TIME_SEPARATOR}${slot}`
}

/** What at least one of `days` shares: a row that shares no less than this shares no less than any. */
function sharedOnAnyOf(days: readonly PlannedSharing[]): PlannedSharing {
  return {
    stricter: [...new Set(days.flatMap(({ stricter }) => stricter))],
    locationVisible: days.some(({ locationVisible }) => locationVisible),
    descriptionVisible: days.some(({ descriptionVisible }) => descriptionVisible),
    shared: [...new Set(days.flatMap(({ shared }) => shared))],
  }
}

/** The numbers of a series' times, its own included. */
function slotNumbers({ slots }: Pick<SeriesRow, 'slots'>): number[] {
  return [BASE_SLOT, ...slots.map(slotNumber)]
}

/** `startAt`'s day on the wall clock of `zone`, as a key, and its weekday. */
function localDayOf(zone: string | null, startAt: Date) {
  const { year, month, day } = zonedWallClock(zone ?? DEFAULT_TIME_ZONE, startAt)
  return { key: `${year}-${month + 1}-${day}`, weekday: localWeekday(year, month, day) }
}

/**
 * `planned`, held to what a person made stricter by hand on a stored row than its
 * series was `before`, and where they set its sharing (`setByHand`), to all of
 * it. A private row a Google link names hands its level on whatever the series
 * was.
 */
function handedOn(old: HandingRow, before: Sharing, planned: Sharing): Sharing {
  const cut = keepHandCuts(old, before, planned)
  const kept =
    old.linked && old.visibility === 'private' ? { ...cut, visibility: old.visibility } : cut
  return old.byHand ? noLooserThan(kept, old) : kept
}

/** `old` as it counts without a sharing choice (`counted`). */
function countedAs(
  old: HandingRow,
  { sharedBlockIds, ...level }: SharingLevel = levelOf(old),
): HandingRow {
  const details = old.details.map(({ id }) => ({ id, shared: sharedBlockIds.includes(id) }))
  return { linked: old.linked, byHand: old.byHand, ...level, details }
}

/** The series merged into `series`, and those merged into them: a merge leaves their past to them. */
async function mergedSources(series: SeriesRow): Promise<readonly SeriesRow[]> {
  const found = new Map<string, SeriesRow>()
  let into = [series.id]
  while (into.length > 0) {
    const sources = await db
      .select()
      .from(eventSeries)
      .where(allOf(eq(eventSeries.userId, series.userId), inArray(eventSeries.mergedIntoId, into)))
    const fresh = sources.filter(({ id }) => id !== series.id && !found.has(id))
    for (const source of fresh) found.set(source.id, source)
    into = fresh.map(({ id }) => id)
  }
  return [...found.values()]
}

/**
 * `planned`, each row holding what a person made stricter by hand
 * (`keepHandCuts`) on any row of the series on its local day. The day is read
 * once and counts whole: every row standing on it before the save, whatever its
 * time, number or status, the ones the save removes, the ones it keeps and those
 * moved there from another day alike, and the rows a merged series left with a
 * source (`mergedSources`). The rows the save keeps are only read here. "By
 * hand" is measured against the row's own series, for `current` as it was before
 * the save, at the row's time of the weekday it stands on. A private row a
 * Google link names hands its level on also where the series was private, for
 * the reason `openingCarry` leaves it. A save changes no zone, so days are read
 * in the series' own on both sides.
 *
 * `counted` is what a stored row counts as without a sharing choice
 * (`countedSessions`), by id: `bases` is worked out from it, beside the rows.
 *
 * `read` holds the rows a planned one took its sharing from. `stood` and `days`
 * tell a row that moves onto a planned day afterwards from one that stood
 * elsewhere all along (`sharingAsRead`).
 */
async function withHandCuts(
  planned: readonly EventInsert[],
  current: SeriesRow,
  next: SeriesRow,
  counted: ReadonlyMap<string, SharingLevel>,
): Promise<PlannedRows> {
  const starts = planned.flatMap(({ startAt }) => startAt?.getTime() ?? [])
  const bases = new Map<EventInsert, SharingLevel>()
  if (starts.length === 0) {
    return { rows: planned, bases, read: [], stood: {}, days: {} }
  }
  const sources = new Map((await mergedSources(current)).map((source) => [source.id, source]))
  const rowsNear: StandingRow[] = await db
    .select({
      id: events.id,
      startAt: events.startAt,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: events.details,
      seriesSlot: events.seriesSlot,
      linked: sql<boolean>`${linked()}`,
      seriesId: events.seriesId,
      byHand: setByHand(),
    })
    .from(events)
    .where(
      allOf(
        inArray(events.seriesId, [current.id, ...sources.keys()]),
        eq(events.userId, current.userId),
        gte(events.startAt, new Date(Math.min(...starts) - SAME_DAY_REACH_MS)),
        lte(events.startAt, new Date(Math.max(...starts) + SAME_DAY_REACH_MS)),
      ),
    )
  const standing = rowsNear.flatMap((row) => {
    if (row.startAt === null) return []
    const { key, weekday } = localDayOf(current.timeZone, row.startAt)
    const source = sources.get(row.seriesId ?? current.id) ?? current
    const before = sharingOn(source, { weekday, slot: row.seriesSlot })
    return [{ row, key, at: row.startAt.getTime(), before }]
  })
  const onDay = Map.groupBy(standing, ({ key }) => key)
  const read = new Set<StandingRow>()
  const days: Record<string, PlannedSharing> = {}
  const rows = planned.map((row) => {
    if (!row.startAt) return row
    const day = localDayOf(current.timeZone, row.startAt)
    const slot = row.seriesSlot ?? BASE_SLOT
    const heeded = onDay.get(day.key) ?? []
    const own = sharingOn(next, { weekday: day.weekday, slot })
    const cuts = heeded.map(({ row: old, before }) => {
      read.add(old)
      return { id: old.id, before, old: { ...old, details: storedBlockShares(old.details) } }
    })
    const sharing = cuts.reduce((kept, { old, before }) => handedOn(old, before, kept), own)
    const shared = plannedSharing(sharing)
    const sameDay = days[day.key]
    days[day.key] = sameDay === undefined ? shared : sharedOnAnyOf([sameDay, shared])
    if (heeded.length === 0) return row
    const { visibility, locationVisible, descriptionVisible, details } = sharing
    // No mark goes along, as in generation: a rebuilt session is nobody's own edit
    // yet, and a marked dose would stand still at every check-in.
    const held = {
      ...row,
      visibility,
      locationVisible,
      descriptionVisible,
      details: dropMarks(details),
      sharingByHand: heeded.some(({ row: old }) => old.byHand),
    }
    if (counted.size > 0) {
      const base = cuts.reduce(
        (kept, { id, old, before }) => handedOn(countedAs(old, counted.get(id)), before, kept),
        own,
      )
      bases.set(held, levelOf(base))
    }
    return held
  })
  const stood = Object.fromEntries(standing.map(({ row, at }) => [row.id, at]))
  return { rows, bases, read: [...read], stood, days }
}

/** The planned rows once more, with what sessions of other days hand on to them. */
interface HandedRows {
  readonly rows: readonly EventInsert[]
  readonly bases: ReadonlyMap<EventInsert, SharingLevel>
  /** Fails the save's batch once one of those is no longer as read; null for none. */
  readonly held: BatchItem<'pg'> | null
}

/**
 * `planned`, each row also holding what the sessions of other days it stands
 * for (`sessionsHandedOn`) hand on, as `withHandCuts` does with those of its
 * own day: a rule that runs on another weekday makes no session share more than
 * the one that went.
 */
async function withHandedOn(request: KeepRequest): Promise<HandedRows> {
  const { current, planned, bases, counted } = request
  const { from, held } = await sessionsHandedOn(request)
  const handedBases = new Map(bases)
  const rows = planned.map((row) => {
    const handing = from.get(row)
    if (handing === undefined) return row
    const olds = handing.map(({ slot, startAt, shares, byHand, base }) => {
      const { weekday } = localDayOf(current.timeZone, startAt)
      const old = { ...shares, linked: false, byHand }
      return { old, base: countedAs(old, base), before: sharingOn(current, { weekday, slot }) }
    })
    // Complete: a planned row always has its sharing.
    const own = row as Sharing
    const { visibility, locationVisible, descriptionVisible, details } = olds.reduce(
      (kept, { old, before }) => handedOn(old, before, kept),
      own,
    )
    const handed: EventInsert = {
      ...row,
      visibility,
      locationVisible,
      descriptionVisible,
      details,
      sharingByHand: row.sharingByHand === true || olds.some(({ old }) => old.byHand),
    }
    if (counted.size > 0) {
      const { sharedBlockIds, ...level } = bases.get(row) ?? levelOf(row)
      const ownBase: Sharing = {
        ...level,
        details: own.details.map((block) => ({
          ...block,
          shared: sharedBlockIds.includes(block.id),
        })),
      }
      const base = olds.reduce(
        (kept, { base: old, before }) => handedOn(old, before, kept),
        ownBase,
      )
      handedBases.set(handed, levelOf(base))
    }
    return handed
  })
  return { rows, bases: handedBases, held }
}

/** Whether an `events` row shares less in any part than `planned`, a `PlannedSharing` as jsonb. */
function sharesLess(planned: SQL): SQL {
  // Unshared as `storedBlockShares` reads it: `shared` missing or anything but
  // true. Silent, so a list that does not read is no error.
  const unshared = sql`jsonb_path_exists(${events.details}, 'strict $[*] ? (@.id == $ids[*] && ((@.shared == true) is unknown || !(@.shared == true)))', jsonb_build_object('ids', ${planned} -> 'shared'), true)`
  return allOf(
    or(
      sql`${planned} -> 'stricter' @> to_jsonb(${events.visibility}::text)`,
      sql`((${planned} -> 'locationVisible')::boolean and not ${events.locationVisible})`,
      sql`((${planned} -> 'descriptionVisible')::boolean and not ${events.descriptionVisible})`,
      unshared,
    ),
  )
}

/** The `rows` that share less than the series' sessions are made with, or were set by hand. */
function apartFrom(series: SeriesRow, rows: SQL): SQL {
  const sharing = [series, ...series.dayVariants].map(({ details }) =>
    plannedSharing({ ...series, details: parseStoredDetails(details ?? series.details, 'series') }),
  )
  const less = sharesLess(sql`${JSON.stringify(sharedOnAnyOf(sharing))}::jsonb`)
  return allOf(rows, or(setByHand(), less))
}

/** What the rows planned on the day an `events` row stands on share, null where none is. */
function plannedOn(clock: ZoneClock, days: PlannedRows['days']): SQL {
  // The day as `localDayOf` writes it.
  const day = sql`to_char(${clock(events.startAt)}, 'FMYYYY-FMMM-FMDD')`
  return sql`${JSON.stringify(days)}::jsonb -> ${day}`
}

/**
 * Whether an `events` row is no longer where it stood when `withHandCuts` read
 * the rows near the planned ones, or was not among them, and now stands on a
 * planned day sharing less in any part than some row planned there, whatever its
 * time. Starts are compared, not days, so a row that has not moved never counts,
 * whatever it shares and wherever it stands. To the millisecond, as a `Date`
 * holds them.
 * A CASE, for its order: the day is read only for a moved row that shares less
 * than some planned day.
 */
function movedOntoStricter(clock: ZoneClock, { stood, days }: PlannedRows): SQL {
  const at = sql`floor(extract(epoch from ${events.startAt}) * 1000)::text`
  const moved = sql`${at} is distinct from ${JSON.stringify(stood)}::jsonb ->> ${events.id}::text`
  const onSomeDay = sql`${JSON.stringify(sharedOnAnyOf(Object.values(days)))}::jsonb`
  const planned = plannedOn(clock, days)
  // By name, so what a far mark plans, thousands of rows, is sent once and not
  // for each part compared.
  const less = sql`(select ${sharesLess(sql`planned.sharing`)} from (select ${planned} as sharing offset 0) as planned)`
  return sql`case when ${moved} and ${sharesLess(onSomeDay)} then ${less} end`
}

/**
 * Fails a rebuild's batch, as `ruleWriteHeld` does, when the sharing of a row
 * `planned.read` holds has changed since, or a stricter row has moved onto a
 * planned day (`movedOntoStricter`), so the planned rows are never written
 * without it. It goes right before the DELETE, and locks every row `removable`
 * as it starts: an edit made to one meanwhile either is seen here or waits for
 * the save. The rows of a day the save leaves alone are among them, since a
 * planned row takes their sharing too; one that has left the planned days
 * meanwhile passes. A row that turns `removable` only later is not compared.
 * Each row is compared as locked, so an edit the lock waited for counts.
 * In id order, as a day check-in locks its events (`lockEvents`), so the two
 * wait for each other and never deadlock over these rows. A row that is not
 * `removable`, removed or kept, passes, and so does one where only a dose a
 * check-in steps moved: a planned row takes the plan of the series.
 */
function sharingAsRead(removable: SQL, clock: ZoneClock, planned: PlannedRows): BatchItem<'pg'> {
  const asRead = Object.fromEntries(
    planned.read.map(({ id, visibility, locationVisible, descriptionVisible, details }) => [
      id,
      { visibility, locationVisible, descriptionVisible, details },
    ]),
  )
  const sent = sql`${JSON.stringify(asRead)}::jsonb -> ${events.id}::text`
  const stored = sql`jsonb_build_object('visibility', ${events.visibility}, 'locationVisible', ${events.locationVisible}, 'descriptionVisible', ${events.descriptionVisible}, 'details', ${events.details})`
  const differs = sql`${withoutSteppedDetails(sent)} <> ${withoutSteppedDetails(stored)}`
  const changed = sql`(case when ${differs} then ${plannedOn(clock, planned.days)} is not null else false end)`
  const standing = db
    .select({
      changed: sql<boolean>`${changed}`.as('changed'),
      arrived: sql<boolean>`${movedOntoStricter(clock, planned)}`.as('arrived'),
    })
    .from(events)
    .where(removable)
    .orderBy(asc(events.id))
    .for('update')
    .as('standing')
  // Either is null for a row it has nothing to compare with, which refuses nothing.
  return db
    .select({
      held: sql<number>`1 / (count(*) filter (where ${standing.changed} or ${standing.arrived}) = 0)::int`,
    })
    .from(standing)
}

/** The sessions moved by hand onto the weekday a save rebuilds, and off it. */
interface MovedSessions {
  /** Those of another weekday that stand on it: they stay, and hold none of its times. */
  readonly movedIn: ReadonlySet<string>
  /** Of those, the ones with no `moved_from_at` to tell them by. */
  readonly unrecorded: readonly string[]
  /** Its own that stand on another day, by id (`movedOffAsRead`). */
  readonly movedOff: readonly string[]
  /** The days those are the session of, which get no second one. */
  readonly keptSlotStarts: readonly KeptSlotStart[]
  /**
   * The start the edited session was moved from, on another weekday. Saved, it is
   * the session of the day it stands on, so that day gets its own again.
   */
  readonly formerStart: Date | null
  /** The edited session is still that of the day it was moved from: this day gets its own. */
  readonly editedStays: boolean
}

const NONE_MOVED: MovedSessions = {
  movedIn: new Set(),
  unrecorded: [],
  movedOff: [],
  keptSlotStarts: [],
  formerStart: null,
  editedStays: false,
}

/**
 * The `MovedSessions` of `weekday` among `later`, the rows of `current`. A session is
 * the one of the day it was moved from (`moved_from_at`); with none stored, of the
 * day it stands on, unless it is off its time there beside another of that time. A
 * day some other session of the same time also stands for is not kept: that one is
 * rebuilt like any.
 */
async function movedAcross(
  current: SeriesRow,
  later: SQL,
  removable: SQL,
  clock: ZoneClock,
  weekday: number,
  now: Date,
  edited: EditedOccurrence | undefined,
): Promise<MovedSessions> {
  const rows = await db
    .select({
      id: events.id,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      movedFromAt: events.movedFromAt,
      seriesSlot: events.seriesSlot,
      status: events.status,
      checkedIn: hasCheckIn(),
      goes: sql<boolean>`${removable}`,
    })
    .from(events)
    .where(allOf(later, or(onWeekday(clock, weekday), cameFrom(clock, weekday))))
    .orderBy(asc(events.startAt), asc(events.id))
  const read = rows.flatMap((row) => {
    if (row.startAt === null) return []
    const origin = localDayOf(current.timeZone, row.movedFromAt ?? row.startAt)
    return [
      {
        ...row,
        own: origin.weekday === weekday,
        time: dayTimeKey(origin.key, row.seriesSlot),
        stands: localDayOf(current.timeZone, row.startAt).weekday === weekday,
      },
    ]
  })
  const others = read.filter(({ id }) => id !== edited?.id)
  const stoodFor = new Set(others.flatMap(({ own, stands, time }) => (own && stands ? [time] : [])))
  const off = others.filter(({ stands }) => !stands)
  const strays = others.filter(
    (row) => row.goes && row.stands && row.movedFromAt === null && !onStoredSlot(current, row),
  )
  // With no other session of its time that day, the first of them is that day's own.
  const unrecorded = strays.filter((row) => {
    const sameTime = read.filter(({ own, stands, time }) => own && stands && time === row.time)
    const owner = sameTime.find((one) => !strays.some(({ id }) => id === one.id)) ?? sameTime[0]
    return owner !== row
  })
  // One that is over, done or checked in stays the session of the day it came from.
  const self = read.find(({ id, movedFromAt }) => id === edited?.id && movedFromAt !== null)
  const editedStays =
    self !== undefined &&
    (self.startAt! <= now || self.status !== 'pending' || self.checkedIn === true)
  return {
    movedIn: new Set([...others.filter(({ own }) => !own), ...unrecorded].map(({ id }) => id)),
    unrecorded: unrecorded.map(({ id }) => id),
    movedOff: off.map(({ id }) => id),
    keptSlotStarts: off.flatMap(({ movedFromAt, seriesSlot, time }) =>
      movedFromAt === null || stoodFor.has(time)
        ? []
        : [{ startAt: movedFromAt, slot: seriesSlot }],
    ),
    formerStart: self === undefined || self.own || editedStays ? null : self.movedFromAt,
    editedStays,
  }
}

/**
 * Fails a rebuild's batch, as `ruleWriteHeld` does, when a session of `weekday`
 * was moved off it, or back onto it, since `movedAcross` read them: the plan has a
 * new session for the day such a one was moved from, or none. It locks the `later`
 * rows it compares, in the order `sharingAsRead` does.
 */
function movedOffAsRead(
  later: SQL,
  clock: ZoneClock,
  weekday: number,
  movedOff: readonly string[],
): BatchItem<'pg'> {
  const off = allOf(cameFrom(clock, weekday), not(onWeekday(clock, weekday)))
  const read = sql`${JSON.stringify(movedOff)}::jsonb @> to_jsonb(${events.id}::text)`
  const standing = db
    .select({ changed: sql<boolean>`(${off}) <> (${read})`.as('changed') })
    .from(events)
    .where(later)
    .orderBy(asc(events.id))
    .for('update')
    .as('standing')
  return db
    .select({
      held: sql<number>`1 / (count(*) filter (where ${standing.changed}) = 0)::int`,
    })
    .from(standing)
}

/** The row was moved by hand from a day of `weekday` on `clock`. */
function cameFrom(clock: ZoneClock, weekday: number): SQL {
  return sql`coalesce(extract(dow from ${clock(events.movedFromAt)}) = ${weekday}, false)`
}

/** The row's start falls on `weekday` (0 = Sunday) on `clock`. */
export function onWeekday(clock: ZoneClock, weekday: number): SQL {
  return sql`extract(dow from ${clock(events.startAt)}) = ${weekday}`
}

/** The row is for the time `slot` of a day its start falls on, on `clock`. */
export function atWeekdaySlot(clock: ZoneClock, { weekday, slot }: WeekdaySlot): SQL {
  return allOf(onWeekday(clock, weekday), eq(events.seriesSlot, slot))
}

/** The row stands on `weekday` and was not moved there by hand from another. */
function ofWeekday(clock: ZoneClock, weekday: number): SQL {
  return allOf(onWeekday(clock, weekday), or(isNull(events.movedFromAt), cameFrom(clock, weekday)))
}

/** `atWeekdaySlot`, but for a row moved there by hand from another weekday. */
export function ofWeekdaySlot(clock: ZoneClock, { weekday, slot }: WeekdaySlot): SQL {
  return allOf(ofWeekday(clock, weekday), eq(events.seriesSlot, slot))
}

/**
 * The UPDATEs a save's fills make, read on `clock`. One per
 * weekday fill (cybond-specs#46, #887): the `upcoming` rows on that weekday
 * take its title or description. Fixed and linked rows too, as "Every
 * <Weekday>" fills them: a fill moves nothing. A row a check-in names only
 * when `daysFillCheckedIn` ("Every <Weekday>"): an Events-page save leaves it
 * as it is (#903, owner ruling: "Skip checked-in rows"). Then one per base
 * fill (#888): the `upcoming` rows no check-in names, on every weekday but
 * those that keep their own, take the series' new title or description.
 * `at` says which rows are a weekday's: a rebuild of one weekday leaves out
 * those moved there from another (`ofWeekdaySlot`).
 */
function fillWrites(
  upcoming: SQL,
  clock: ZoneClock,
  fills: SaveFills,
  now: Date,
  at = atWeekdaySlot,
) {
  const unchecked = fills.daysFillCheckedIn ? [] : [noCheckIn()]
  const days = fills.days
    .filter(({ fill }) => Object.keys(fill).length > 0)
    .map(({ fill, ...time }) =>
      db
        .update(events)
        .set({ ...fill, updatedAt: now })
        .where(allOf(upcoming, ...unchecked, at(clock, time))),
    )
  const base = fills.base.map(({ fill, besides }) =>
    db
      .update(events)
      .set({ ...fill, updatedAt: now })
      .where(allOf(upcoming, noCheckIn(), ...besides.map((time) => not(at(clock, time))))),
  )
  return [...days, ...base]
}

/**
 * The series row a create stores for `userId` (already derived from a verified
 * identity by the caller), under a new id and not yet written. Shared by
 * `createSeriesFor` and `createDaySeriesFor`. `anchor` (the input's
 * `anchorStartAt`, never itself a column) is stored as `startsAt`, so a rule
 * edit never regenerates before it (#202); null leaves it null.
 * `generatedThrough` is the mark the create's generation starts from; the row
 * is stored with the mark that generation ends at (`createAndGenerate`).
 */
async function newSeriesRow(
  userId: string,
  data: CreateSeries,
  anchor: Date | null,
  generatedThrough: Date | null,
): Promise<PlannedSeriesRow> {
  // Omitted visibility / location / description flags follow the caller's
  // calendarPrefs (cybond-specs#8), shared with createEvent and createEvents.
  const sharing = await resolveSharingFor(userId, data)

  return {
    // The client's id when it named the series (#646, safe to retry), else a new one.
    id: data.id ?? randomUUID(),
    userId,
    title: data.title,
    description: data.description ?? null,
    location: data.location ?? null,
    color: data.color ?? null,
    visibility: sharing.visibility,
    locationVisible: sharing.locationVisible,
    descriptionVisible: sharing.descriptionVisible,
    // A series is a habit by default (#798); a one-off is tracked only on request.
    tracked: data.tracked ?? true,
    weeklyTarget: data.weeklyTarget ?? null,
    fixed: data.fixed ?? false,
    remindMinutesBefore: data.remindMinutesBefore ?? null,
    usesGear: false,
    details: dropMarks(data.details ?? []),
    freq: data.freq,
    weekdays: data.weekdays ?? null,
    dayOfMonth: data.dayOfMonth ?? null,
    nthOrdinal: data.nthOrdinal ?? null,
    nthWeekday: data.nthWeekday ?? null,
    month: data.month ?? null,
    startMinutes: data.startMinutes,
    durationMin: data.durationMin,
    timeZone: data.timeZone ?? null,
    until: data.until ?? null,
    startsAt: anchor,
    generatedThrough,
    importOffsetMin: 0,
    wasImported: false,
    importFrom: null,
    importSkips: null,
    // Generation reads each weekday's overrides (cybond-specs#46).
    dayVariants: (data.dayVariants ?? []).map((variant) => withVariantDetails(variant, dropMarks)),
    slots: data.slots ?? [],
    mergedIntoId: null,
  }
}

/**
 * Not compared (#646): the id is the read's own condition, a sweep moves the
 * mark, and the last two are not read (`SERIES_ROW_COLUMNS`).
 */
const NOT_THE_CREATE: ReadonlySet<string> = new Set([
  'id',
  'generatedThrough',
  'importFrom',
  'importSkips',
])

/**
 * The series a failed create's batch stored after all (#646), null when nobody
 * can tell because the read failed too, or undefined.
 * neon-http can lose a batch's reply after it committed, and a retry under the
 * client's id meets that row: its INSERT conflicts on the key, and the whole
 * batch, occurrences included, rolls back. The row is read by id AND owner, so
 * another user's series under that id is never read, and it counts only when
 * every column the create sets still says what the planned row does (a key sent
 * as `undefined` is not stored, `sameContent`); any other row leaves the create
 * failed.
 */
async function storedCreate(planned: PlannedSeriesRow): Promise<SavedSeriesRow | null | undefined> {
  try {
    const [stored] = await db
      .select(SERIES_ROW_COLUMNS)
      .from(eventSeries)
      .where(and(eq(eventSeries.id, planned.id), eq(eventSeries.userId, planned.userId)))
      .limit(1)
    if (!stored) return undefined
    const same = Object.entries(planned).every(
      ([key, value]) =>
        NOT_THE_CREATE.has(key) || sameContent(stored[key as keyof typeof stored], value),
    )
    return same ? stored : undefined
  } catch {
    // The create's own failure is the one logged.
    return null
  }
}

/**
 * Creates the series and generates it over `window` from `startMark`, all or
 * nothing (#244, #375). The occurrences are planned first, from the row as it
 * will be stored (a new id, nothing written yet), and the row, marked through
 * where that plan ends, goes in ONE `db.batch` with them: one transaction on
 * neon-http. So no sweep ever sees the row without its occurrences (it would
 * fill the same span beside them), a throw leaves nothing to undo, and a
 * function killed mid-request leaves either the whole series or none of it.
 * After a throw, a row the batch stored after all is the answer (`storedCreate`).
 * When that cannot be read either, this throws: the callers take that as no
 * answer and say it may be saved.
 */
async function createAndGenerate(
  userId: string,
  data: CreateSeries,
  anchor: Date | null,
  startMark: Date | null,
  window: GenerationWindow,
  now: Date,
  begunBy?: Date,
): Promise<SeriesResult> {
  const planned = await newSeriesRow(userId, data, anchor, startMark)

  let series: SavedSeriesRow | undefined
  try {
    const plan = await planSeriesGeneration(planned, now, window, { sharingChoices: [] })
    const rows = begunBy ? stampBegun(plan.rows, begunBy) : plan.rows
    const [[inserted]] = await db.batch([
      db
        .insert(eventSeries)
        .values({ ...planned, generatedThrough: plan.generatedThrough })
        .returning(SERIES_ROW_COLUMNS),
      ...(rows.length > 0 ? [db.insert(events).values(rows)] : []),
    ])
    series = inserted
  } catch (err) {
    const stored = await storedCreate(planned)
    if (!stored) {
      // The name only: a driver error holds the statement and its bound values.
      logger.error(
        { userId, seriesId: planned.id, errorName: errorName(unwrapQueryError(err)) },
        'Series create failed',
      )
      // A new Error: the driver's holds the statement and its bound values.
      if (stored === null) throw new Error(CREATE_UNCONFIRMED)
      return { error: CREATE_FAILED }
    }
    series = stored
  }
  if (!series) return { error: 'Insert failed' }

  revalidatePath('/calendar')
  revalidatePath('/events')
  return { data: series }
}

/** Validates `input`, inserts one series owned by `userId` and generates it. */
export async function createSeriesFor(userId: string, input: unknown): Promise<SeriesResult> {
  const parsed = createSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const data = parsed.data
  const anchor = data.anchorStartAt ?? null
  const now = new Date()
  // Start-anchor seeding: generation begins at the anchor, not today.
  const startMark = anchor ? anchorMark(anchor) : null

  const result = await createAndGenerate(
    userId,
    data,
    anchor,
    startMark,
    createWindow(now, { startsAt: anchor, timeZone: data.timeZone ?? null }),
    now,
    now,
  )
  if ('data' in result) logger.info({ userId, seriesId: result.data.id }, 'Series created')
  return result
}

/**
 * A Shift drag across days (cybond-specs#26) as ONE weekly series on the
 * dragged weekdays, same start and length, ending with the last dragged day.
 * The client derives the rule (`deriveDaySeries`, src/lib/day-series.ts); a
 * batch it rejects stays separate events via `createEvents`. Generation runs
 * over the dragged span itself, not the sliding window from now, so dragged
 * days already behind now (or past the 8-week horizon) are created too; the
 * schema caps that span under a week.
 */
export async function createDaySeriesFor(userId: string, input: unknown): Promise<SeriesResult> {
  const parsed = createDaySeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { anchorStartAt, duplicateOf, ...rule } = parsed.data
  // A Duplicate laid over several days shares no more than its source does now.
  const sharing =
    duplicateOf === undefined ? {} : await createSharingFor(userId, { ...rule, duplicateOf })

  // Generated from the anchor mark, so stored marked through `until`. `to` is
  // exclusive and `until` inclusive: one past `until` covers the last day.
  const result = await createAndGenerate(
    userId,
    { ...rule, ...sharing, freq: 'weekly' },
    anchorStartAt,
    anchorMark(anchorStartAt),
    { from: anchorStartAt, to: new Date(rule.until.getTime() + 1) },
    new Date(),
  )
  if ('data' in result) logger.info({ userId, seriesId: result.data.id }, 'Day series created')
  return result
}

/** The refusal that names a Fixed session by its day and time, on the person's clock. */
async function fixedInTheWay(userId: string, startAtMs: number, zone: string): Promise<string> {
  const [prefs] = await db
    .select({ use24h: calendarPrefs.use24h })
    .from(calendarPrefs)
    .where(eq(calendarPrefs.userId, userId))
  const when = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: prefs?.use24h === true ? '2-digit' : 'numeric',
    minute: '2-digit',
    hourCycle: prefs?.use24h === true ? 'h23' : 'h12',
  }).format(startAtMs)
  return fixedSessionInTheWay(when)
}

/** What the rule makes on the local day of `start`, unless a session stands for that time. */
async function formerDayRows(
  next: SeriesRow,
  now: Date,
  window: GenerationWindow,
  start: Date,
  options: GenerationOptions,
): Promise<readonly EventInsert[]> {
  const day = localDayOf(next.timeZone, start)
  const { rows } = await planSeriesGeneration(next, now, window, {
    ...options,
    skipFixedDays: true,
    skipStartedDay: true,
    onlyWeekday: day.weekday,
  })
  return rows.filter(
    ({ startAt }) => startAt != null && localDayOf(next.timeZone, startAt).key === day.key,
  )
}

/**
 * A rule change (#295): the new rule, the DELETE of the upcoming occurrences,
 * the rebuilt ones and the generation mark go in ONE `db.batch`, which neon-http
 * sends as one transaction, so the edit applies fully or not at all.
 *
 * Only this series' FUTURE PENDING occurrences are replaced: past and completed
 * rows, and any other series' rows, are untouched. The rebuilt rows carry the
 * series' new fill fields, `fixed` and the reminder included, never before the
 * series' first day; one starting past the horizon is rebuilt there (#202).
 *
 * An occurrence the person fixed on its own is kept (#285): nothing bulk
 * removes a fixed event, so the DELETE's own WHERE leaves it out, and the
 * rebuild skips the local day it sits on (`skipFixedDays`), as it skips today
 * when today's occurrence has already started (`skipStartedDay`, #291). A
 * series that was fixed itself reaches here only when this call un-fixes it,
 * which frees its upcoming occurrences (cybond-specs#9): all are rebuilt,
 * but for the events a link points at (below).
 *
 * The rows are worked out first (`planSeriesGeneration`), from the row as it
 * will be stored and the occurrences as the DELETE will leave them
 * (`replacing`); the batch then cannot read between its statements. A row
 * fixed after that read and before the batch is still kept by the DELETE's
 * WHERE, but its day was not skipped; one un-fixed in that window is removed
 * by the DELETE though its day was skipped. Check-ins the same way (#771): one
 * saved in that window is kept by the DELETE but its slot is not deduplicated,
 * and one removed in that window leaves its slot empty. Not so for a row whose
 * reminder is near (last paragraph): fixed, completed or checked in within that
 * window, it stays alone on its start. A failure anywhere writes nothing.
 *
 * An imported series keeps what Google holds (#416, docs/agents/google-import.md):
 * the rebuild skips the slots Google does not hold (`importedSkipSlots`, the
 * sweep's own read: the master's EXDATEs and the original slots of its
 * cancelled and overridden instances) and the all-day rows an ended copy of the
 * meeting left (`importedAllDaySpans`), and the DELETE never removes an event
 * a link points at (`notLinked`, as the sync's series clear), so an override's
 * event stays, with its link. The plan is told where those kept events stand
 * (`linkedStartsAfter`, as `replacing.keptStartAtMs`) and puts no new
 * occurrence on one's instant. A kept event still carries the series' old
 * `fixed` when this call changes it (stored fixed when the call un-fixes the
 * series, free when it fixes one): the batch gives it the new value after the
 * DELETE, when only kept rows are left to match, as a `fixed` change with no
 * rule change reaches every upcoming occurrence (cybond-specs#9). A series
 * that was never imported has none of this. A skipped slot is matched by its
 * local day as well as its instant (#518): Google's slots stand at the series'
 * old time, so the rebuild skips their days (`skippedDays`), and a new time or
 * weekday never fills a day Google skips nor stands beside an override on
 * its original day. An override Google moved to another day holds only its
 * own instant there (#475), beside that day's own occurrence, as in Google.
 *
 * An occurrence a check-in names is kept too (#771): the DELETE leaves it out
 * (`noCheckIn`, src/server/check-in-kept.ts, as the sync's series clear does),
 * so it keeps its id and the check-in its `event_id`, and the plan's own read
 * sees it kept and puts no new occurrence on its instant
 * (`planSeriesGeneration`). Like a linked row it holds no day, so a new time
 * of day stands beside it, and it takes a new `fixed` or reminder lead time
 * with the other kept rows (below). Past the series' end (`until`, as an end
 * moved earlier leaves it) such a row leaves the series instead (#873): the
 * statement right after the DELETE clears its `seriesId`, read on the rows'
 * state before any carry, so it stays as a one-off with its id, takes none of
 * the series' new values, and nothing of the series stands past its end. The
 * one exception is a save that un-fixes the series (#882): the detach frees
 * the row too, since a fixed series' rows are fixed by it alone, so no fixed
 * one-off is left that no one fixed. Only the rows the DELETE would remove but
 * for their check-in: one fixed on its own or linked keeps its link, and a row
 * with no check-in is deleted as before. A weekday-scoped rebuild detaches
 * that weekday's alone, as its DELETE takes no other. The row an "Every
 * <Weekday>" edit moves is left out of that statement, so its own move always
 * finds it; when its NEW start is past the end, two statements right after
 * the move take it out of the series on the same conditions (#882): detached
 * when a check-in names it, else deleted, as the DELETE takes any such row.
 *
 * Every kept row, linked, checked in or fixed on its own, still carries the old reminder
 * lead time when this call changes it: the batch gives it the new one after
 * the DELETE, re-armed, as a reminder change with no rule change reaches every
 * upcoming occurrence (#480, cybond-specs#5). `is distinct from` compares, so a
 * row with no reminder matches a new lead time and one with any matches null.
 * A `tracked` change reaches every pending occurrence the DELETE leaves, past
 * ones too (#798, `trackedCarry`); the rebuilt rows take it from the plan.
 * Each of `fills` (cybond-specs#46: the weekday-scoped rebuild's own `fill`,
 * or every weekday whose variant names a new title or description, #887)
 * reaches that weekday's upcoming rows last (an Events-page save's only those
 * no check-in names, #903), and the series' own new title or description its
 * upcoming rows no check-in names (#888), so the kept ones match the rebuilt
 * ones. A rebuild of every day also removes the rows past the series' end,
 * whatever their time (#888): a mid-day `until` can leave one there.
 *
 * A reminder already pushed does not go out again (cybond-specs#5): a row the
 * DELETE would take whose start and lead time the plan repeats, and whose
 * reminder has opened or is about to, is updated in place instead
 * (`keepRemindedRows`), with its id and, unless it was moved meanwhile, its stamp.
 * One deleted between that lookup and the batch stays deleted. That UPDATE writes
 * the planned row whole, sharing included, so it goes after the detach and every
 * sharing carry, which would otherwise read the new values as the old row's, and
 * before the `fixed` carry, which could take the row out of the DELETE's
 * condition. The row ends as the INSERT would have left it, but for its id, its
 * stamp and its creation time.
 *
 * Stricter sharing (`fills.cut`) reaches every row the DELETE leaves
 * (`sharingCarries`), before the detach, so a row that leaves the series takes it
 * too, and before the INSERT: the rebuilt rows take the new sharing from the
 * plan. What the save opens (`fills.opening`) reaches the upcoming rows the
 * DELETE leaves that sat at the old sharing (`openingCarry`), but for the fixed
 * ones and the ones the detach takes out of the series.
 *
 * A row a person made stricter by hand, removed or kept, hands that part to
 * the row planned on its day (`withHandCuts`), read before the batch;
 * `sharingAsRead` fails the batch when a removed one's sharing changed in
 * between, or when a stricter one has moved onto a planned day. A row updated in
 * place is still one the DELETE's condition names, so the same check covers it.
 * Last, a row whose title is new to it is as strict as the ones that had that
 * title that day (`titleSharing`). A save that gives no row another title, as
 * read, is sent no such step: a kept row and the edited one then hold the batch
 * to the day, and a kept one to the title, they were read with (`startOnItsDay`).
 *
 * A session plan edited by hand goes to the row planned on its day, or the edit
 * writes nothing and names the sessions (`carryEditedPlans`, #1152).
 */
async function editRule(
  userId: string,
  current: TimedSeries,
  values: Partial<SeriesInsert>,
  editWindow: GenerationWindow,
  now: Date,
  day: ScopedEdit | undefined,
  fills: SaveFills,
  onRuleChanged: string,
  // False for a save that sends the blocks, though it writes only changed ones (#898).
  keepsBlocks = values.details === undefined,
): Promise<SeriesResult> {
  const seriesId = current.id
  // A floor ahead of `now` is a day boundary: back it off by 1 ms so the
  // strict `startAt > generatedThrough` check keeps a 00:00 first slot.
  const floored = editWindow.from.getTime() > now.getTime()
  const resetMark = floored
    ? new Date(editWindow.from.getTime() - RULE_FLOOR_OFFSET_MS)
    : editWindow.from
  try {
    const upcoming = futurePendingOccurrences(seriesId, userId, now)
    const edited = day?.edited
    const next = { ...current, ...values, generatedThrough: resetMark } as SeriesRow
    // The zone the rebuild plans in: the scoped DELETE's weekday, every fill
    // (#888) and the sharing cut are read on its wall clock. No save changes it.
    const zone = current.timeZone ?? DEFAULT_TIME_ZONE
    const clock = zoneClock(zone)
    const end = next.until
    // A weekday-scoped rebuild removes that weekday's rows alone; with no stored
    // mark to stop at, the whole rule is rebuilt. Only the slots it changed, in any
    // case (cybond-specs#58). A session moved by hand counts for the day it came
    // from: one that left the weekday or came to it stays as it is (`movedAcross`).
    // A rebuild of every day also takes the rows past the end (#888).
    const weekday = current.generatedThrough === null ? undefined : day?.weekday
    const oneDay = weekday !== undefined
    const slotRows = day && inArray(events.seriesSlot, [...day.slots])
    const pastEnd = (rows: SQL): SQL =>
      end === null || oneDay ? rows : allOf(or(rows, gt(events.startAt, end)))
    // The edited row is moved by its own statement below, never removed.
    const spared = edited === undefined ? [] : [ne(events.id, edited.id)]
    // Kept on every rebuild: linked and checked-in rows, and fixed ones unless the series is.
    const unlocked = unlockedIn(current)
    const unkept = [...unlocked, noCheckIn()]
    const removable = allOf(upcoming, ...unkept, ...spared)
    // Read once it has begun too: moved, it may still be the session of another day.
    const movedEdited =
      edited === undefined ? [] : [allOf(eq(events.id, edited.id), isNotNull(events.movedFromAt))]
    const later = allOf(
      eq(events.seriesId, seriesId),
      eq(events.userId, userId),
      or(gt(events.startAt, now), gt(events.movedFromAt, now), ...movedEdited),
    )
    const moved = oneDay
      ? await movedAcross(current, later, removable, clock, weekday, now, edited)
      : NONE_MOVED
    const recorded =
      moved.unrecorded.length === 0 ? [] : [notInArray(events.id, [...moved.unrecorded])]
    const ofDay = oneDay ? [allOf(ofWeekday(clock, weekday), ...recorded)] : []
    const severalTimes = current.slots.length > 0 || next.slots.length > 0
    // A time removed before can have sessions left.
    const manyADay = severalTimes || current.holdsExtraTime
    const scoped =
      oneDay || (day !== undefined && severalTimes && current.generatedThrough !== null)
    const scopeOf = (inSlots: SQL | undefined): SQL[] =>
      !scoped || inSlots === undefined ? [] : [pastEnd(allOf(...ofDay, inSlots))]
    const outside = scoped ? slotNumbers(next).filter((slot) => !day!.slots.includes(slot)) : []
    const stale =
      next.fixed === current.fixed ? null : allOf(upcoming, eq(events.fixed, current.fixed))
    const lead = next.remindMinutesBefore ?? null
    const staleLead =
      lead === (current.remindMinutesBefore ?? null)
        ? null
        : allOf(upcoming, sql`${events.remindMinutesBefore} is distinct from ${lead}`)
    const fixedRows = importedFixedRows(userId)
    const [skipSlots, keptStartAtMs, spans, choicesRead] = await Promise.all([
      importedSkipSlots(userId, fixedRows),
      linkedStartsAfter(userId, seriesId, now),
      importedAllDaySpans(fixedRows),
      sharingChoicesOf(userId, [next], now),
    ])
    const choices = choicesRead.get(seriesId) ?? []
    // The other weekdays keep their rows, so a scoped rebuild plans through the
    // stored mark, before the horizon or past it, and never moves it back: the
    // sweep still owes every weekday what lies beyond it, and plans this one
    // there with the rest. A session with its own plan on the mark's own day
    // reaches to the end of that day (`reachingOwnPlans`), and the mark follows:
    // no other weekday has a time on that day, and the times left alone are made
    // there below. A series that ends before the mark takes the generator's mark.
    const stored = scoped ? current.generatedThrough : null
    const bounded =
      stored === null
        ? editWindow
        : { from: editWindow.from, to: new Date(stored.getTime() + MARK_INCLUSIVE_OFFSET_MS) }
    const horizon = stored ?? editWindow.to
    // A session whose time no save has any more takes no new one, so it asks for no reach.
    const reachable = allOf(upcoming, ...unkept, ...scopeOf(slotRows), ...spared)
    const ownPlans = await reachingOwnPlans(current, reachable, bounded, horizon)
    // A save that keeps the upcoming sessions' sharing makes the last of them
    // again itself, wherever their new time or day is (`reachingMoved`), and so
    // does one with sessions that share less than the series, or set by hand.
    const handsOn = fills.keepsSharing || (await anySession(apartFrom(current, reachable)))
    const { window, through } = handsOn
      ? await reachingMoved({
          current,
          next,
          removed: reachable,
          everyDay: stored === null,
          window: ownPlans,
        })
      : { window: ownPlans, through: null }
    const reached = window.to > bounded.to
    const imported = {
      skipStartAtMs: skipSlots.get(seriesId),
      skipLocalDays: skippedDays(current.timeZone, skipSlots.get(seriesId)),
      keptAllDaySpans: spans.get(seriesId),
      // Held to the choices once they have the hand cuts, below.
      sharingChoices: 'afterwards',
    } as const
    const plan = await planSeriesGeneration(next, now, window, {
      ...imported,
      skipFixedDays: true,
      skipStartedDay: true,
      replacing: {
        after: now,
        keepFixed: !current.fixed,
        keptStartAtMs,
        ...(edited && { movedId: edited.id }),
        ...(manyADay && { stored: current }),
      },
      ...(oneDay && { leftOut: moved.movedIn, keptSlotStarts: moved.keptSlotStarts }),
      onlyWeekday: weekday,
      onlySlots: scoped ? day?.slots : undefined,
    })
    const blocking = plan.pairing?.blocking
    if (blocking !== undefined) {
      return { error: await fixedInTheWay(userId, blocking.startAtMs, zone) }
    }
    // With no `replacing`, a plan is told of the kept starts here.
    const beside = {
      ...imported,
      skipStartAtMs: new Set([...(skipSlots.get(seriesId) ?? []), ...keptStartAtMs]),
    }
    const former =
      edited === undefined || moved.formerStart === null
        ? []
        : await formerDayRows(next, now, bounded, moved.formerStart, {
            ...beside,
            leftOut: new Set([edited.id]),
            onlySlots: day?.slots,
          })
    // Past the stored mark the sweep would have made the times left alone, and
    // the mark is about to pass them: they are made here as it makes them.
    const owed =
      reached && outside.length > 0
        ? await planSeriesGeneration(
            next,
            now,
            { from: bounded.to, to: window.to },
            { ...beside, onlySlots: outside },
          )
        : { rows: [] }
    const read = [...(plan.pairing?.byStart.values() ?? []), ...(plan.pairing?.unpaired ?? [])]
    // A session whose time an earlier save removed goes with any scope, by its id.
    const numbered = [...slotNumbers(current), ...slotNumbers(next)]
    const left = read.flatMap(({ id, slot }) => (numbered.includes(slot) ? [] : [id]))
    const inSlots = left.length === 0 ? slotRows : allOf(or(slotRows, inArray(events.id, left)))
    const scope = scopeOf(inSlots)
    const removed = allOf(upcoming, ...unkept, ...scope, ...spared)
    const mark =
      stored === null || reached || plan.generatedThrough < stored ? plan.generatedThrough : stored
    // The edited row stands on its day at its new time: no planned row of its
    // slot beside it, unless it is still that of the day it was moved from. An
    // edit that names a row changes that row's slot alone.
    const planned =
      edited === undefined || moved.editedStays
        ? plan.rows
        : plan.rows.filter(
            (row) =>
              !row.startAt ||
              day?.slots.includes(row.seriesSlot ?? BASE_SLOT) !== true ||
              localDayKeys(current.timeZone, [row.startAt.getTime(), edited.startAt.getTime()])
                .size > 1,
          )
    const sessions =
      choices.length === 0
        ? []
        : ((await storedSessionsOf(userId, [next], now)).get(seriesId) ?? [])
    const shared = countedSessions(current, choices, sessions)
    const counted = new Map(shared.map(({ eventId, level }) => [eventId, level]))
    const plannedRows = await withHandCuts(
      [...planned, ...former, ...owed.rows],
      current,
      next,
      counted,
    )
    const keep = {
      current,
      planned: plannedRows.rows,
      bases: plannedRows.bases,
      counted,
      pairing: plan.pairing,
      through,
      removed,
      removable,
      now,
    }
    const keeping = fills.keepsSharing
      ? await keepUpcomingSharing(keep)
      : handsOn
        ? await withHandedOn(keep)
        : { ...plannedRows, held: null }
    // Last on the new rows, whatever else the save opens: a session keeps the
    // sharing chosen for it alone (cybond-specs#64).
    const heldTo = (stored: readonly SessionSharingChoice[]) =>
      applyChoices({
        rule: next,
        choices: stored,
        rows: keeping.rows,
        baseOf: (row) => keeping.bases.get(row) ?? levelOf(row),
        stored: shared,
      })
    const applied = heldTo(choices)
    const rebuiltCount = planned.length + former.length
    const rebuiltRows = applied.rows.slice(0, rebuiltCount)
    const owedRows = applied.rows.slice(rebuiltCount)
    const settled = choices.flatMap(({ id, version }) => {
      const heldDates = applied.heldDates.get(id)
      return heldDates === undefined ? [] : [{ id, seriesId, version, heldDates }]
    })
    // Moved past the end, the edited row leaves the series: detached when a
    // check-in names it, else deleted, as the DELETE takes any such row (#882).
    const editedRow =
      end === null || edited === undefined || edited.startAt <= end
        ? null
        : allOf(upcoming, eq(events.id, edited.id), ...unlocked)
    // Plans edited by hand go along, or the save asks first (#1152).
    const goes = editedRow ? allOf(or(removed, allOf(editedRow, noCheckIn()))) : removed
    const agreed = fills.replaceEditedPlans
    const plans = await carryEditedPlans({
      current,
      planned: rebuiltRows,
      goes,
      removable,
      agreed,
      ...(manyADay && { pairing: plan.pairing }),
    })
    if ('refusal' in plans) return plans.refusal
    // A row at a start and lead that stand is rewritten, not replaced, so a
    // reminder already pushed for it does not go out again (cybond-specs#5).
    // Split after the hand cuts, so a kept row holds them as an inserted one does.
    const ownRows = allOf(
      eq(events.userId, userId),
      eq(events.seriesId, seriesId),
      ...spared,
      ...(oneDay ? [or(...ofDay, not(onWeekday(clock, weekday)))] : []),
    )
    // Every number a session of this series has, but for the times left alone.
    const rebuilt = new Set(
      [...numbered, ...read.map(({ slot }) => slot)].filter((slot) => !outside.includes(slot)),
    )
    const { kept, inserts } = await keepRemindedRows(plans.rows, ownRows, now, rebuilt)
    const replaced =
      kept.length === 0
        ? removed
        : allOf(
            removed,
            notInArray(
              events.id,
              kept.map((row) => row.id),
            ),
          )
    const fill = day?.fill ?? {}
    // Past the series' end, a row kept only for its check-in leaves the series
    // (#873). The edited row is detached only after its own move, by its new start.
    const detachable = [...unlocked, hasCheckIn()]
    const detached =
      end === null
        ? null
        : allOf(upcoming, ...detachable, gt(events.startAt, end), ...ofDay, ...spared)
    // A save that un-fixes the series frees the rows it detaches too (#882): a
    // fixed series' rows are fixed by it alone, so none is left a fixed one-off.
    const detach = { seriesId: null, ...(current.fixed && !next.fixed ? { fixed: false } : {}) }
    const variants = variantsWrite(current.dayVariants, values.dayVariants)
    // With one time a day alone a rebuilt row has the title its time had. One
    // written over may have had another, given it by hand.
    const retitled =
      manyADay ||
      titlesDiffer(current, next) ||
      renames(fills) ||
      kept.some(({ title, row }) => title !== row.title)
    const reach = {
      zone,
      now,
      startsMs: [current.lastStartMs, window.to.getTime(), edited?.startAt.getTime() ?? null],
    }
    const titles = retitled
      ? titleSharing({ ...reach, userId, seriesId, before: current, editedId: edited?.id })
      : NO_TITLE_STEP
    const leaving = [replaced, ...(detached ? [detached] : [])]
    // A choice the opening rewrites is stored once, with the dates it holds here.
    const settledWrites = (writes: ChoiceWrites): ChoiceWrites => {
      const { heldDates } = heldTo(writes.kept)
      return {
        ...writes,
        kept: writes.kept.map((one) => ({
          ...one,
          heldDates: heldDates.get(one.id) ?? one.heldDates,
        })),
      }
    }
    const opened = fills.opening
      ? await openingCarry(
          { userId, seriesId, upcoming, leaving, settle: settledWrites },
          fills.opening,
          clock,
          now,
        )
      : []
    const cutBlocks = fills.cut?.blocks ?? []
    // The opening goes by the weekday a row stands on. One moved there from a
    // weekday whose block goes off in this save has it off.
    const offAgain =
      fills.opening && fills.opening.from.blocks.length > 0 && cutBlocks.length > 0
        ? [sharingCarry(userId, blocksAlone(cutBlocks), clock, now, eq(events.seriesId, seriesId))]
        : []
    const [[updated]] = await db.batch([
      db
        .update(eventSeries)
        .set({ ...values, ...variants.set, generatedThrough: mark, updatedAt: SERIES_STAMP })
        .where(
          allOf(
            ownSeriesRow(seriesId, userId),
            ruleAsRead(current, variants.planDays),
            fillAsRead(current),
            seriesSharingAsRead(current, keepsBlocks),
          ),
        )
        .returning(SERIES_ROW_COLUMNS),
      // The commit point (#851): a rule, or a field or sharing the planned rows
      // are given, edited since `current` was read fails the batch here, before
      // any occurrence write, and rolls it all back.
      ruleWriteHeld(seriesId, userId),
      ...titles.before,
      ...plans.held,
      ...(oneDay ? [movedOffAsRead(allOf(later, ...spared), clock, weekday, moved.movedOff)] : []),
      ...(Object.keys(plannedRows.days).length > 0
        ? [sharingAsRead(removable, clock, plannedRows)]
        : []),
      ...(keeping.held ? [keeping.held] : []),
      db.delete(events).where(replaced),
      ...(fills.cut ? sharingCarries(seriesId, userId, fills.cut, clock, now) : []),
      // Before the other carries, on the rows as they stood: one of them first
      // (the `fixed` one above all) could leave the WHERE missing them. A detached
      // row is out of the series, so it takes none of the carries below.
      ...(detached
        ? [
            db
              .update(events)
              .set({ ...detach, updatedAt: now })
              .where(detached),
          ]
        : []),
      // Before the `fixed` carry, so a row counts as fixed as it stood.
      ...opened,
      ...offAgain,
      // After the opening, which leaves the choices it wrote out of this one.
      ...(settled.length > 0 ? [storeReadDates(userId, settled)] : []),
      // After the sharing carries, so they never widen what this writes, and
      // before the `fixed` one, which the condition reads. Under the DELETE's own
      // condition: a row completed, fixed, linked or checked in since the plan's
      // read stays as it is, alone on its slot.
      ...kept.map(({ id, title, row }) =>
        db
          .update(events)
          .set({
            ...rewrittenRow(row, now),
            ...(!retitled && row.startAt
              ? { startAt: startOnItsDay(reach, row.startAt, title) }
              : {}),
          })
          .where(allOf(eq(events.id, id), removed)),
      ),
      ...(stale ? [db.update(events).set({ fixed: next.fixed, updatedAt: now }).where(stale)] : []),
      ...(staleLead
        ? [
            db
              .update(events)
              .set({ remindMinutesBefore: lead, reminderSentAt: null, updatedAt: now })
              .where(staleLead),
          ]
        : []),
      ...(next.tracked === current.tracked
        ? []
        : [trackedCarry(seriesId, userId, next.tracked, now)]),
      // A far mark plans more rows than one statement binds: they go in runs, in
      // this batch, so the save still lands whole. A row binds at most one value
      // per key.
      ...chunks([...inserts, ...owedRows], (row) => Object.keys(row).length).map((run) =>
        db.insert(events).values(run),
      ),
      // The edited row moves whatever kept it from the DELETE: fixed (the
      // caller's allowFixed), linked, checked in or past (cybond-specs#46).
      ...(edited === undefined
        ? []
        : [
            db
              .update(events)
              .set({
                ...fill,
                startAt: retitled ? edited.startAt : startOnItsDay(reach, edited.startAt),
                endAt: edited.endAt,
                reminderSentAt: rearmedReminderSentAt(events.startAt, edited.startAt),
                // A done or past session is still the one of the day it was moved from.
                movedFromAt: sql`case when ${and(
                  eq(events.status, 'pending'),
                  gt(events.startAt, now),
                  noCheckIn(),
                )} then null else ${events.movedFromAt} end`,
                updatedAt: now,
              })
              .where(
                allOf(
                  eq(events.id, edited.id),
                  eq(events.userId, userId),
                  eq(events.seriesId, seriesId),
                ),
              ),
          ]),
      // Spared by the detach above: moved first, it leaves only if its new start
      // is past the end. Detached first, so the DELETE after finds only a row
      // no check-in names.
      ...(editedRow
        ? [
            db
              .update(events)
              .set({ ...detach, updatedAt: now })
              .where(allOf(editedRow, hasCheckIn())),
            db.delete(events).where(allOf(editedRow, noCheckIn())),
          ]
        : []),
      // Last, so the rows the DELETE kept on each filled weekday take a new
      // title or description as the rebuilt ones did from the plan
      // (cybond-specs#46), on that weekday alone even when the whole rule was
      // rebuilt, and the series' own new one on the rest (#888).
      ...(oneDay
        ? fillWrites(allOf(upcoming, ...recorded), clock, fills, now, ofWeekdaySlot)
        : fillWrites(upcoming, clock, fills, now)),
      // After every write that reads a row's time by its number: one that stays
      // where another time now runs is that time's session from here on.
      ...(plan.renumbered ?? []).map(({ id, slot }) =>
        db
          .update(events)
          .set({ seriesSlot: slot })
          .where(
            allOf(eq(events.id, id), eq(events.userId, userId), eq(events.seriesId, seriesId)),
          ),
      ),
      ...titles.after,
      ...sharingMarks(userId, current, values),
    ])
    // A series gone since the read with no rows planned: the UPDATE matched
    // nothing. With rows, the series FK refuses the INSERT and the batch throws.
    return updated ? { data: updated } : { error: NOT_FOUND }
  } catch (err) {
    const failure = seriesWriteFailure(err)
    logger.error({ userId, seriesId, ...failure }, 'Series rule edit failed')
    return { error: refusedSave(failure, onRuleChanged) }
  }
}

/**
 * A save that changes `fixed`, the reminder lead time, `tracked`, a variant's
 * title or description, or the series' own, or that changes the sharing, and no
 * rule (#387). Owner ruling: marking a repeating series Fixed fixes the
 * occurrences already on the calendar too (and un-fixing frees them); a new
 * reminder lead time reaches them the same way and re-arms each one that
 * changes (cybond-specs#5). A variant's new title or description reaches its
 * weekday's upcoming rows (#887), and the series' own its upcoming rows, both
 * only those no check-in names (#888, #903, `fillWrites`). These are the
 * exceptions to the fill-field rule a rule-free save makes; past and completed
 * rows are untouched, but for `tracked`, which reaches past pending rows too
 * (#798, `trackedCarry`), and stricter sharing, which reaches every row
 * (`sharingCarries`); sharing a save opens up reaches the upcoming rows that
 * sat at the old one, but for the fixed ones (`openingCarry`). The series row
 * (first, #446) and that carry go in ONE
 * `db.batch`, one transaction on neon-http, as a rule change does (#295): they
 * are never out of step, and a failure writes neither, so nothing is put back
 * and a re-save sees the change again. The batch needs no read between its
 * statements: the carry's values are the save's own. `ruleWriteHeld`, right
 * after the series write, fails the batch when that write was refused, so no
 * row takes a change its series did not: a series merged into another since the
 * read keeps its past sessions as they are (cybond-specs#57). A series gone
 * since the read passes it and leaves no occurrence of it to match (its delete
 * takes them or unlinks them).
 *
 * `values` holds no rule column, and `change` the variants a save changes (#922). Those,
 * the fills, and the blocks a save stops or starts sharing are worked out from
 * the rule as `read` (its days, variants and zone), so then the series row is
 * written only while it holds that rule (`ruleAsRead`, #851). The variants and
 * the fills are worked out from the series' own title and description too, so
 * those are held as well (`textAsRead`, #898). A fixed, reminder or tracked
 * carry, or a changed level or location or description share, reads neither and
 * lands beside such an edit. Sharing sent is written only while `held` holds, so a series
 * made stricter since the read stays so, one opened since is not left open by a
 * save that sends it closed, and a merged list goes only over the one it was
 * merged with. A new title brings the
 * sharing it had that day (`titleSharing`).
 */
async function carryToOccurrences(
  userId: string,
  read: TimedSeries,
  values: PgUpdateSetSource<typeof eventSeries>,
  now: Date,
  change: OccurrenceChange,
): Promise<SeriesResult> {
  const seriesId = read.id
  try {
    // Built before the batch: a missing part throws with nothing sent.
    const upcoming = futurePendingOccurrences(seriesId, userId, now)
    const { cut, opening } = change.fills
    const variantsWritten = change.dayVariants !== undefined
    const variants = variantsWrite(read.dayVariants, change.dayVariants)
    const textRead = variantsWritten || change.fills.days.length > 0 || change.fills.base.length > 0
    const asRead =
      textRead ||
      (cut !== null && cut.blocks.length > 0) ||
      (opening !== null && opening.from.blocks.length > 0)
    const seriesWrite = db
      .update(eventSeries)
      .set({ ...values, ...variants.set, updatedAt: SERIES_STAMP })
      .where(
        // A rule as read holds `until`, which a merge ends: it covers a merge too.
        whileHeld(
          asRead
            ? allOf(
                ownSeriesRow(seriesId, userId),
                ruleAsRead(read, variants.planDays),
                ...(textRead ? [textAsRead(read)] : []),
                ...(variantsWritten ? [seriesSharingAsRead(read)] : []),
              )
            : standingSeriesRow(seriesId, userId),
          change.held,
        ),
      )
      .returning(SERIES_ROW_COLUMNS)
    const carried =
      change.fixed !== undefined || change.lead
        ? [db.update(events).set(carriedOccurrenceValues(now, change)).where(upcoming)]
        : []
    const retracked =
      change.tracked === undefined ? [] : [trackedCarry(seriesId, userId, change.tracked, now)]
    const clock = zoneClock(change.zone)
    const unshared = cut ? sharingCarries(seriesId, userId, cut, clock, now) : []
    const opened = opening
      ? await openingCarry({ userId, seriesId, upcoming }, opening, clock, now)
      : []
    const filled = fillWrites(upcoming, clock, change.fills, now)
    const titles = renames(change.fills)
      ? titleSharing({
          userId,
          seriesId,
          before: read,
          zone: change.zone,
          now,
          startsMs: [read.lastStartMs],
        })
      : NO_TITLE_STEP
    const [[updated]] = await db.batch([
      seriesWrite,
      ruleWriteHeld(seriesId, userId),
      ...titles.before,
      // Before the `fixed` carry, so a row counts as fixed as it stood.
      ...opened,
      ...carried,
      ...retracked,
      // Either order of these two writes the same rows: the cut reads and sets
      // the sharing columns alone, the fills a title and a description, and
      // neither moves the start whose weekday both may match on.
      ...unshared,
      ...filled,
      ...titles.after,
      ...sharingMarks(userId, read, values),
    ])
    return updated ? { data: updated } : { error: NOT_FOUND }
  } catch (err) {
    const failure = seriesWriteFailure(err)
    logger.error({ userId, seriesId, ...failure }, 'Series occurrences update failed')
    return { error: refusedSave(failure, change.onRuleChanged) }
  }
}

/** How often a save is worked out again over a list that moved under it, before it is refused. */
export const LIST_MERGE_RETRIES = 2

/**
 * Whether a save that wrote nothing is worth working out again: the series
 * stands, holds everything in `held`, and `moved` says a list the save merged
 * over is another one now.
 */
export async function mergedListMoved(
  userId: string,
  seriesId: string,
  held: readonly SQL[],
  moved: SQL,
): Promise<boolean> {
  const [row] = await db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(allOf(ownSeriesRow(seriesId, userId), ...held, moved))
    .limit(1)
  return row !== undefined
}

/**
 * Validates `input` and edits one whole series, only when `userId` owns it. A
 * list merged over one that moved before the write is merged again, `retries`
 * times at most.
 * With `unlessFixed` (Cy's cards) a fixed series takes no change at all, a
 * rename neither, and the write holds the series to being unfixed still: one
 * fixed since the read answers `SERIES_CHANGED` (a rule edit always holds it,
 * `fillAsRead`).
 */
export async function updateSeriesFor(
  userId: string,
  input: unknown,
  retries = LIST_MERGE_RETRIES,
  { unlessFixed = false }: WriteOptions = {},
): Promise<SeriesResult> {
  const parsed = updateSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const {
    id,
    usesGear,
    expectedSlots,
    expectedTime,
    detailsSharedChanged,
    detailsBase,
    dayVariantsSharedChanged,
    replaceEditedPlans,
    upcomingSharing,
    ...sent
  } = parsed.data

  const [current] = await db
    .select({ ...getTableColumns(eventSeries), ...seriesSessions(id, userId) })
    .from(eventSeries)
    .where(ownSeriesRow(id, userId))
    .limit(1)

  if (!current) return { error: NOT_FOUND }
  // cybond-specs#57: a merged-away series keeps its past; changes go to the merged series.
  if (current.mergedIntoId) return { error: SERIES_MERGED }
  if (unlessFixed && current.fixed) return { error: SERIES_FIXED }

  if (sent.slots?.length && (await isImportedSeries(userId, id))) {
    return { error: SERIES_SLOTS_IMPORTED }
  }
  // The times were edited from a list that changed since (cybond-specs#58):
  // saved, they would undo that change, and a new time could take a number now
  // held. A change after this read is refused by the write itself (`ruleAsRead`),
  // with the same answer, or `SERIES_CHANGED` for a save that sent no times.
  // The schema takes no `slots` without `expectedSlots`.
  const timesSent = sent.slots !== undefined
  if (timesSent && !(expectedSlots && sameSlots(current.slots, expectedSlots))) {
    return { error: SERIES_TIMES_CHANGED }
  }
  // The series' own time, typed over one that changed since.
  if (
    expectedTime &&
    (expectedTime.startMinutes !== current.startMinutes ||
      expectedTime.durationMin !== current.durationMin)
  ) {
    return { error: SERIES_CHANGED }
  }
  const onRuleChanged = timesSent ? SERIES_TIMES_CHANGED : SERIES_CHANGED

  // A form's lists go over the ones stored now (`mergeDetails`), and their
  // blocks keep the stored Shared where the person did not change it.
  const storedDetails = parseStoredDetails(current.details, 'series')
  const details =
    sent.details === undefined || detailsBase === undefined
      ? sent.details
      : mergeDetails(sent.details, storedDetails, detailsBase, detailsSharedChanged)
  const dayVariants =
    sent.dayVariants === undefined || dayVariantsSharedChanged === undefined
      ? sent.dayVariants
      : variantsKeepingShared(
          sent.dayVariants,
          { ...current, details: storedDetails },
          dayVariantsSharedChanged,
        )
  if (details === null || dayVariants === null) return { error: DETAILS_FULL }
  const fields = {
    ...sent,
    ...(details === undefined
      ? {}
      : { details: keepStoredShared(details, storedDetails, detailsSharedChanged) }),
    ...(dayVariants === undefined ? {} : { dayVariants }),
  }
  // Fetch-merge-revalidate (mirrors updateEvent's merge pattern, events.ts): a
  // partial payload can enforce
  // field-level rules but not the per-freq cross-field invariants it can't
  // see. Merge the input over the stored row and re-validate the WHOLE
  // object against the full create schema BEFORE writing.
  //
  // Rule-mode fields (weekdays/dayOfMonth/nthOrdinal/nthWeekday/month) only
  // fall back to the CURRENT row's value when `freq` is staying the same (and,
  // for a monthly rule, its mode too: `setsDayOfMonth` below) —
  // when freq is CHANGING, an unsupplied rule-mode field is treated as
  // absent (null on write), never carried over from the old freq's rule.
  // Without this, e.g. a weekly→monthly edit that only supplies `dayOfMonth`
  // would leak the old `weekdays` into the merged object and fail the
  // per-freq superRefine (monthly forbids weekdays).
  //
  // `details` is the exception to the merge: it joins the merged object (and
  // the write) only when the input supplies it. An edit that leaves it out
  // never re-validates or rewrites the stored list, so a stored list that no
  // longer parses cannot block saving the series' other fields.
  const freqChanging = fields.freq !== undefined && fields.freq !== current.freq
  // A monthly mode switch with freq unchanged (#934): a patch that sets one
  // mode (day of month, or the nth weekday) drops the stored other mode's
  // fields, since the merged rule may carry only one. A patch setting both
  // keeps both, and validation refuses it.
  const setsDayOfMonth = fields.dayOfMonth !== undefined
  const setsNthWeekday = fields.nthOrdinal !== undefined || fields.nthWeekday !== undefined
  // Marked before anything is compared with the stored row, or a save that
  // changes no plan would read as one that does; and while a new time still has
  // the number it was sent with, so each list is compared with its own.
  const sentPlans = markedPlans(fields, current)
  const times = mergedTimes(
    current,
    await numberedTimes(userId, current, {
      slots: fields.slots,
      dayVariants: sentPlans.dayVariants,
    }),
    ruleDaysOf(
      fields.freq ?? current.freq,
      fields.weekdays ?? (freqChanging ? null : current.weekdays) ?? [],
    ),
  )
  const merged = {
    title: fields.title !== undefined ? fields.title : current.title,
    description: fields.description !== undefined ? fields.description : current.description,
    location: fields.location !== undefined ? fields.location : current.location,
    color: fields.color !== undefined ? fields.color : current.color,
    visibility: fields.visibility !== undefined ? fields.visibility : current.visibility,
    locationVisible:
      fields.locationVisible !== undefined ? fields.locationVisible : current.locationVisible,
    descriptionVisible:
      fields.descriptionVisible !== undefined
        ? fields.descriptionVisible
        : current.descriptionVisible,
    tracked: fields.tracked !== undefined ? fields.tracked : current.tracked,
    weeklyTarget: fields.weeklyTarget !== undefined ? fields.weeklyTarget : current.weeklyTarget,
    fixed: fields.fixed !== undefined ? fields.fixed : current.fixed,
    remindMinutesBefore:
      fields.remindMinutesBefore !== undefined
        ? fields.remindMinutesBefore
        : current.remindMinutesBefore,
    ...(sentPlans.details !== undefined ? { details: sentPlans.details } : {}),
    freq: fields.freq !== undefined ? fields.freq : current.freq,
    weekdays:
      fields.weekdays !== undefined
        ? fields.weekdays
        : freqChanging
          ? undefined
          : (current.weekdays ?? undefined),
    dayOfMonth:
      fields.dayOfMonth !== undefined
        ? fields.dayOfMonth
        : freqChanging || setsNthWeekday
          ? undefined
          : (current.dayOfMonth ?? undefined),
    nthOrdinal:
      fields.nthOrdinal !== undefined
        ? fields.nthOrdinal
        : freqChanging || setsDayOfMonth
          ? undefined
          : (current.nthOrdinal ?? undefined),
    nthWeekday:
      fields.nthWeekday !== undefined
        ? fields.nthWeekday
        : freqChanging || setsDayOfMonth
          ? undefined
          : (current.nthWeekday ?? undefined),
    month:
      fields.month !== undefined
        ? fields.month
        : freqChanging
          ? undefined
          : (current.month ?? undefined),
    startMinutes: fields.startMinutes !== undefined ? fields.startMinutes : current.startMinutes,
    durationMin: fields.durationMin !== undefined ? fields.durationMin : current.durationMin,
    until: fields.until !== undefined ? fields.until : (current.until ?? undefined),
    // Sent variants are merged by weekday and slot over the stored ones (#932,
    // `mergeSentVariants`) and checked as sent; stored times and variants the
    // merged rule no longer runs are dropped (cybond-specs#46, `mergedTimes`).
    slots: times.slots,
    dayVariants: times.dayVariants,
  }

  // The stored zone is left out: one from before #299 (a raw offset) may no
  // longer parse, and must not block an edit, which never changes it.
  // The same goes for text stored before the caps (#871): only sent text is checked.
  // The title is required, so it is always checked, cut to its cap: a sent one
  // already met the cap in updateSeriesSchema, and a stored one from before the
  // cap (#423) stands in cut to it. The write keeps a stored title whole.
  const revalidated = createSeriesSchema.safeParse({
    ...merged,
    title: merged.title.slice(0, MAX_TITLE_LENGTH),
    description: fields.description === undefined ? undefined : merged.description,
    location: fields.location === undefined ? undefined : merged.location,
    color: fields.color === undefined ? undefined : merged.color,
  })
  if (!revalidated.success) return { error: z.flattenError(revalidated.error) }

  // A rule-shape edit (any field that changes what/when the sweep generates)
  // invalidates future not-yet-occurred pending occurrences; an edit of
  // location/color/weeklyTarget/details alone leaves existing rows as they are:
  // those apply at generation time only. `fixed` and
  // `remindMinutesBefore` are the exceptions: a change also reaches future
  // pending occurrences (below); so is `tracked`, which reaches every pending
  // occurrence, past ones too (#798, `trackedCarry`); a variant's new title or
  // description, which reaches its weekday's upcoming rows no check-in names
  // (#887, #903); the series' own title or description, which reaches its
  // upcoming rows no check-in names (#888, `baseFills`); and stricter sharing (a
  // stricter level, or a share switched off), which reaches every row of the
  // series (`sharingCarries`). A looser one reaches the upcoming rows that sat at
  // the old one, but for the fixed ones (`openingCarry`).
  const daysChanged =
    merged.freq !== current.freq ||
    !weekdaysEqual(merged.weekdays, current.weekdays) ||
    numOrNull(merged.dayOfMonth) !== numOrNull(current.dayOfMonth) ||
    numOrNull(merged.nthOrdinal) !== numOrNull(current.nthOrdinal) ||
    numOrNull(merged.nthWeekday) !== numOrNull(current.nthWeekday) ||
    numOrNull(merged.month) !== numOrNull(current.month) ||
    !untilEqual(merged.until, current.until)
  const ruleChanged =
    daysChanged ||
    merged.startMinutes !== current.startMinutes ||
    merged.durationMin !== current.durationMin

  // A variant's or an extra time's own start or length is a rule change too
  // (cybond-specs#46, #58): the times that moved, on the days as stored.
  const rule: SlotRule = { ...merged, weekdays: merged.weekdays ?? null }
  const moved = daysChanged ? [] : movedTimes(current, rule)
  const rebuild = ruleChanged || moved.length > 0

  // Fixed guard (cybond-specs#9), the series twin of updateEvent's: a fixed
  // series' rule cannot change unless the SAME call clears fixed (the dialog's
  // "turn Fixed off, then edit Repeat" save). Cy's series cards never send `fixed`.
  if (rebuild && current.fixed && fields.fixed !== false) {
    return { error: SERIES_FIXED }
  }
  const fixedChanged = merged.fixed !== current.fixed
  const reminderChanged =
    (merged.remindMinutesBefore ?? null) !== (current.remindMinutesBefore ?? null)
  const trackedChanged = merged.tracked !== current.tracked

  const now = new Date()
  // The regeneration window, floored at the series' first day (#202).
  const editWindow = ruleEditWindow(now, {
    startsAt: current.startsAt,
    timeZone: current.timeZone,
  })
  // The save's own fields, those it changes alone (#898). The rule's are
  // written by a rule edit, or by a save that changes the variants, and then
  // only as read (#922, below).
  const changedFill = changedColumns(current, {
    title: merged.title,
    description: merged.description ?? null,
    location: merged.location ?? null,
    color: merged.color ?? null,
    tracked: merged.tracked,
    weeklyTarget: merged.weeklyTarget ?? null,
    fixed: merged.fixed,
    remindMinutesBefore: merged.remindMinutesBefore ?? null,
    visibility: merged.visibility,
    locationVisible: merged.locationVisible,
    descriptionVisible: merged.descriptionVisible,
    ...(merged.details !== undefined ? { details: merged.details } : {}),
  })
  const fillValues: Partial<SeriesInsert> = {
    ...changedFill,
    // The series row only: switching it off leaves the person's items where they are (#758).
    ...(usesGear !== undefined ? changedColumns(current, { usesGear }) : {}),
  }
  // One weekday's new slot and nothing else carried or filled: that weekday
  // alone is rebuilt. Anything more takes the whole rule's rebuild, since every
  // weekday's rows would take it.
  // A variant's new title or description reaches its weekday's upcoming rows
  // (#887), on the saved rule's days alone (#888); the series' own reaches the rest.
  const dayFills = variantFills(current, merged, ruleDaysOf(merged.freq, merged.weekdays ?? []))
  const saved = { ...merged, details: merged.details ?? current.details }
  const opening = seriesOpening(current, saved, current.slots)
  // Own blocks that go, with their weekday or their time or for the series' own
  // blocks there, open nothing by themselves: only what the save shares more
  // where its blocks stay is kept from the upcoming sessions.
  const ownStays = current.dayVariants.filter(
    ({ weekday, slot }) =>
      variantAt(merged.dayVariants, weekday, slot ?? BASE_SLOT)?.details !== undefined,
  )
  const keepsSharing =
    upcomingSharing !== 'share' &&
    seriesOpening({ ...current, dayVariants: ownStays }, saved, current.slots) !== null
  const fills: SaveFills = {
    days: dayFills,
    base: baseFills(current, merged),
    daysFillCheckedIn: false,
    replaceEditedPlans,
    cut: seriesCut(current, saved, current.slots),
    opening: keepsSharing ? null : opening,
    keepsSharing,
  }
  const scope = Object.keys(changedFill).length > 0 ? undefined : rebuildScope(current, rule, moved)
  let updated: SavedSeriesRow
  if (rebuild) {
    const ruleValues: Partial<SeriesInsert> = {
      freq: merged.freq,
      weekdays: merged.weekdays ?? null,
      dayOfMonth: merged.dayOfMonth ?? null,
      nthOrdinal: merged.nthOrdinal ?? null,
      nthWeekday: merged.nthWeekday ?? null,
      month: merged.month ?? null,
      startMinutes: merged.startMinutes,
      durationMin: merged.durationMin,
      until: merged.until ?? null,
      dayVariants: merged.dayVariants,
      slots: merged.slots,
      ...(addsTime(current.slots, merged.slots) && { importSkips: null }),
    }
    const values = { ...fillValues, ...ruleValues }
    const edited = await editRule(
      userId,
      current,
      values,
      editWindow,
      now,
      scope,
      fills,
      onRuleChanged,
      sentPlans.details === undefined,
    )
    if ('error' in edited) return edited
    updated = edited.data
  } else {
    // No rule change, so no rule column is written back from the read: an
    // "All in series" move or an "Every <Weekday>" edit since then stands
    // (#922). The variants alone may change here (a title, a description or
    // details), and are written guarded (`carryToOccurrences`).
    const slotsChanged = !isDeepStrictEqual(merged.slots, current.slots)
    const variantsChanged =
      slotsChanged || !isDeepStrictEqual(merged.dayVariants, current.dayVariants)
    const values: PgUpdateSetSource<typeof eventSeries> = {
      ...fillValues,
      ...(sentPlans.details !== undefined && changedFill.details !== undefined
        ? { details: blocksKeepingShared(sentPlans.details, detailsSharedChanged) }
        : {}),
      // The variants go beside them, over the ones read (`variantsWrite`).
      ...(slotsChanged ? { slots: merged.slots } : {}),
    }
    const sentSharing = { ...fields, details: sentPlans.details }
    const sharingHeld = [
      ...sharingOpensAsRead(current, sentSharing, detailsSharedChanged),
      ...sharingStaysClosed(current, sentSharing, detailsSharedChanged),
      // Changed ones are written only over those read (`ruleAsRead`).
      ...(variantsChanged
        ? []
        : variantsStayClosed(current, fields.dayVariants, dayVariantsSharedChanged)),
      ...(unlessFixed ? [eq(eventSeries.fixed, false)] : []),
    ]
    // A list merged over the one read is written only while that one stands. One
    // written with variants is held to it already (`seriesSharingAsRead`).
    const listHeld =
      detailsBase !== undefined && values.details !== undefined && !variantsChanged
        ? detailsStill(eventSeries.details, current.details)
        : null
    if (
      listHeld !== null ||
      fixedChanged ||
      reminderChanged ||
      trackedChanged ||
      variantsChanged ||
      dayFills.length > 0 ||
      fills.base.length > 0 ||
      fills.cut !== null ||
      opening !== null ||
      sharingHeld.length > 0
    ) {
      const carriedSave = await carryToOccurrences(userId, current, values, now, {
        dayVariants: variantsChanged ? merged.dayVariants : undefined,
        fixed: fixedChanged ? merged.fixed : undefined,
        lead: reminderChanged ? { value: merged.remindMinutesBefore ?? null } : undefined,
        tracked: trackedChanged ? merged.tracked : undefined,
        fills,
        held: listHeld === null ? sharingHeld : [...sharingHeld, listHeld],
        zone: current.timeZone ?? DEFAULT_TIME_ZONE,
        onRuleChanged,
      })
      if ('error' in carriedSave) {
        const again =
          listHeld !== null &&
          retries > 0 &&
          carriedSave.error === onRuleChanged &&
          (await mergedListMoved(
            userId,
            id,
            [
              ruleAsRead(current, variantsWrite(current.dayVariants, undefined).planDays),
              ...sharingHeld,
            ],
            not(listHeld),
          ))
        return again ? updateSeriesFor(userId, input, retries - 1, { unlessFixed }) : carriedSave
      }
      updated = carriedSave.data
    } else {
      const write = db
        .update(eventSeries)
        .set({ ...values, updatedAt: SERIES_STAMP })
        .where(standingSeriesRow(id, userId))
        .returning(SERIES_ROW_COLUMNS)
      const marks = sharingMarks(userId, current, values)
      const [row] = marks.length > 0 ? (await db.batch([write, ...marks]))[0] : await write
      if (!row) return { error: NOT_FOUND }
      updated = row
    }
  }

  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info(
    { userId, seriesId: id, ruleChanged, fixedChanged, reminderChanged },
    'Series updated',
  )
  return { data: updated }
}

/**
 * "Every <Weekday>"'s time change (cybond-specs#46, `updateSeriesDayFor` in
 * src/server/core/series-edit.ts): stores `dayVariants` on the series `current`
 * (already read for `userId`, its owner) and rebuilds `weekday` alone, the
 * weekday-scoped rule edit `updateSeriesFor` runs for one variant's new slot.
 * The rows the rebuild keeps on that weekday (fixed on their own, linked,
 * checked in) keep their time, as on any rule edit, and take `fill` in the
 * same batch. The caller decides the fixed rules (a fixed series rebuilds its
 * fixed rows too); revalidation is the caller's. A rule changed since the read
 * asks for another save, which reads the rule again.
 */
export async function rebuildSeriesWeekday(
  userId: string,
  current: TimedSeries,
  change: WeekdayRebuild,
): Promise<SeriesResult> {
  const now = new Date()
  const editWindow = ruleEditWindow(now, {
    startsAt: current.startsAt,
    timeZone: current.timeZone,
  })
  const values = { dayVariants: [...change.dayVariants] }
  // It names no sharing, so there is none to carry.
  const fills: SaveFills = {
    days: [change],
    base: [],
    daysFillCheckedIn: true,
    replaceEditedPlans: change.replaceEditedPlans,
    cut: null,
    opening: null,
    keepsSharing: false,
  }
  const scope = { ...change, slots: [change.slot] }
  return editRule(userId, current, values, editWindow, now, scope, fills, OCCURRENCES_UPDATE_ERROR)
}

/** The rows a rule edit keeps: `fixed` ones, those a Google link points at, those checked in. */
function keptOnEdit(fixed: SQL): SQL | undefined {
  return or(fixed, linked(), hasCheckIn())
}

/**
 * `countKeptFixedOccurrencesFor`'s `edit` count for several series in one
 * read, for Cy's series cards; a series that keeps none is not in the answer.
 * For series that are not fixed themselves: a fixed one's rows all count.
 */
export async function countKeptOnEditFor(
  userId: string,
  seriesIds: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  if (seriesIds.length === 0) return new Map()
  const rows = await db
    .select({ seriesId: events.seriesId, count: count() })
    .from(events)
    .where(
      allOf(
        futurePendingOccurrences(seriesIds, userId, new Date()),
        keptOnEdit(eq(events.fixed, true)),
      ),
    )
    .groupBy(events.seriesId)
  // The condition matches no row without a series.
  return new Map(rows.map((row) => [row.seriesId!, row.count]))
}

/**
 * How many of a series' occurrences a change would keep (#285, #481): its
 * upcoming pending occurrences fixed on their own (none when the series row is
 * fixed itself) that a `deleteFuture` spares: fixed on their own, or named by
 * a check-in (#795, `noCheckIn` in `deleteSeriesFor`). The `edit` kind adds the
 * rows a Google link points at, which a rule edit also spares (`notLinked` in
 * `editRule`, with `noCheckIn`, #771); one WHERE, so a row that is two of
 * those counts once. A series `userId` does not own counts
 * zero.
 */
export async function countKeptFixedOccurrencesFor(
  userId: string,
  input: unknown,
): Promise<KeptFixedCountResult> {
  const parsed = keptFixedOccurrencesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { id, kind } = parsed.data
  const fixedOnItsOwn = allOf(eq(events.fixed, true), notExists(fixedSeriesRow(id, userId)))
  const [row] = await db
    .select({ count: count() })
    .from(events)
    .where(
      allOf(
        futurePendingOccurrences(id, userId, new Date()),
        kind === 'edit' ? keptOnEdit(fixedOnItsOwn) : or(fixedOnItsOwn, hasCheckIn()),
      ),
    )
  return { data: { count: row?.count ?? 0 } }
}

/**
 * Deletes one series `userId` owns, and optionally its future pending
 * occurrences. An occurrence fixed on its own is never one of them (#285): the
 * occurrences' DELETE takes a row only when it is not fixed itself, or when
 * the series row is fixed (the delete dialog says so, and its occurrences are
 * fixed because the series is). Nor is one a check-in names, fixed or not
 * (#795, owner ruling: "Keep checked-in rows"), so its check-in still names it.
 * A kept occurrence stays on the calendar as a one-off: the series row's delete
 * nulls its `series_id` (the FK's SET NULL), so no sweep regenerates or deletes
 * beside it.
 * With `unlessFixed` nothing goes when the series row is fixed or
 * any occurrence of the series is, whatever its status or time (the rule
 * `getWriteTargetFor` reads by). An occurrence that is past or completed
 * counts too: it would be unlinked, and a check-in can complete a fixed
 * upcoming one. Each DELETE carries that condition in its own WHERE, as NOT
 * EXISTS subqueries, so no series with a row fixed in the app after a caller's
 * check is deleted; an occurrence fixed between the two DELETEs (one batch,
 * whose statements each see what another transaction committed before it ran)
 * keeps the series row. When the occurrences' DELETE took rows first, the call
 * answers `SERIES_PARTLY_DELETED`, either way, since those rows are gone
 * (#281); otherwise the refusal. A series merged into another
 * (cybond-specs#57) is never deleted: it answers `SERIES_MERGED`, and its
 * upcoming rows already went to the merged series. A write that throws
 * deleted nothing (one statement, or one batch) and answers
 * `SERIES_DELETE_FAILED`, logged by the error's class name.
 *
 * The events added to it (cybond-specs#46) stay as loose one-offs unless
 * `added` is `delete`, and the answer counts both kinds (`deleteWithAdded`).
 */
export async function deleteSeriesFor(
  userId: string,
  input: unknown,
  options: WriteOptions = {},
): Promise<DeleteSeriesResult> {
  const parsed = deleteSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { id, mode, added = 'keep' } = parsed.data
  const now = new Date()
  const guarded = options.unlessFixed === true
  const seriesRow = ownSeriesRow(id, userId)
  // A series merged into another keeps its row, its past and its merge record.
  const standing = standingSeriesRow(id, userId)
  const upcoming = futurePendingOccurrences(id, userId, now)
  let occurrences: SQL
  let series = standing
  if (guarded) {
    const noFixedOccurrence = notExists(
      db.select({ id: events.id }).from(events).where(fixedOccurrences(id, userId)),
    )
    const noFixedSeries = notExists(fixedSeriesRow(id, userId))
    // Each row's own `fixed = false` is what a concurrent fix is re-checked
    // against; the subqueries make each statement all or nothing.
    occurrences = allOf(
      upcoming,
      eq(events.fixed, false),
      noCheckIn(),
      noFixedSeries,
      noFixedOccurrence,
    )
    series = allOf(standing, eq(eventSeries.fixed, false), noFixedOccurrence)
  } else {
    occurrences = allOf(
      upcoming,
      or(eq(events.fixed, false), exists(fixedSeriesRow(id, userId))),
      noCheckIn(),
    )
  }

  // `keep` leaves every occurrence in place: the FK's SET NULL (events.seriesId)
  // unlinks them from the deleted series. `deleteFuture` removes only future
  // pending occurrences before the series row goes, less any fixed on its own
  // and any a check-in names (above, #795), in ONE `db.batch` (one transaction
  // on neon-http) that locks the series row (#447) before either. The sweep's guarded
  // write UPDATEs that row before it inserts (`writeGuardedGenerations`), so it
  // either committed first, and the occurrences' DELETE removes its rows, or it
  // waits for the batch and then finds no row to claim. Two separate DELETEs
  // let a sweep insert between them, and the series row's delete unlinked its
  // rows into one-offs. Past/completed rows are untouched either way.
  const removeSeries = () => db.delete(eventSeries).where(series).returning({ id: eventSeries.id })
  // Either mode's batch takes the person's lock first (#1153): the delete frees
  // Google links through the foreign keys, and a disconnect's "remove" writes
  // the same rows and links in another order.
  // The calendars of what Google made and a merge put in this series list in full
  // next: what was split off there meanwhile comes in (cybond-specs#90).
  const listCalendars = () => listAgain(userId, id, series)
  const removeKeeping = async () =>
    (await db.batch([lockPerson(userId), listCalendars(), removeSeries()]))[2]
  // Asked first, so a series nothing was added to is deleted by the two batches as they are.
  const listed = await addedAtDelete(userId, id, now)
  const removeWithFuture = async () => {
    const [, locked, upcomingRemoved, , removed] = await db.batch([
      lockPerson(userId),
      db.select({ id: eventSeries.id }).from(eventSeries).where(seriesRow).for('update'),
      db.delete(events).where(occurrences).returning({ id: events.id }),
      listCalendars(),
      removeSeries(),
    ])
    // Only the caller's own series row is locked: rows taken from a series the
    // caller does not own are not a partial delete of theirs.
    return { upcomingRemoved: locked.length > 0 ? upcomingRemoved : [], removed }
  }
  let deleted: { id: string }[]
  // The upcoming occurrences the batch removed: none for "keep".
  let upcomingRemoved: { id: string }[] = []
  let addedRemoved = 0
  try {
    if (listed.count > 0) {
      const batch = await deleteWithAdded(userId, id, now, {
        series,
        occurrences: mode === 'deleteFuture' ? occurrences : null,
        added,
      })
      upcomingRemoved = batch.upcomingRemoved
      addedRemoved = batch.addedRemoved
      deleted = batch.removed
    } else if (mode === 'deleteFuture') {
      const batch = await removeWithFuture()
      upcomingRemoved = batch.upcomingRemoved
      deleted = batch.removed
    } else {
      deleted = await removeKeeping()
    }
  } catch (err) {
    // Either mode can meet an import sync in a deadlock (#494): the sync locks
    // event rows, then needs a KEY SHARE on their series row, which this write
    // holds while it waits on those rows. Postgres aborts one of the two; when
    // it is this one, its transaction rolled back (unless the reply was lost
    // after a commit, when a retry finds nothing to delete). The name only: a
    // driver error holds the statement and its bound values.
    logger.error(
      { userId, seriesId: id, errorName: errorName(unwrapQueryError(err)) },
      'Series delete failed',
    )
    return { error: SERIES_DELETE_FAILED }
  }

  if (deleted.length === 0) {
    // The series row's DELETE was refused after the occurrences' took rows
    // (#281): the caller hears that part of the delete happened.
    if (upcomingRemoved.length > 0) {
      revalidatePath('/calendar')
      revalidatePath('/events')
      logger.info({ userId, seriesId: id, mode }, 'Series partly deleted')
      return { error: SERIES_PARTLY_DELETED }
    }
    // A series row that is still there was kept by the condition above: it
    // was merged into another, or (guarded) something of it is fixed.
    const [kept] = await db
      .select({ mergedIntoId: eventSeries.mergedIntoId })
      .from(eventSeries)
      .where(seriesRow)
      .limit(1)
    if (!kept) return { error: NOT_FOUND }
    if (kept.mergedIntoId) return { error: SERIES_MERGED }
    return { error: guarded ? SERIES_FIXED : NOT_FOUND }
  }

  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, seriesId: id, mode, added, addedRemoved }, 'Series deleted')
  if (listed.count === 0) return { data: { success: true } }
  return {
    data: {
      success: true,
      added: { kept: listed.count - addedRemoved, deleted: addedRemoved },
    },
  }
}
