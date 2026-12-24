import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import {
  and,
  asc,
  count,
  eq,
  exists,
  gt,
  gte,
  lte,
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
import { dropMarks, markEdited } from '@/lib/edited-marks'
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
import { NOT_FOUND, SERIES_MERGED } from '@/lib/refusals'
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
import type { DayVariant, SentDayVariant } from '@/lib/schemas/series-variants'
import { visibilitySchema, type Visibility } from '@/lib/schemas/visibility'
import {
  DEFAULT_TIME_ZONE,
  MINUTES_PER_HOUR,
  localDayKeys,
  localWeekday,
  resolveGenerationWindow,
  ruleEditWindow,
  skippedDays,
  slotEnd,
  wallClockToUtc,
  zonedWallClock,
  type GenerationWindow,
} from '@/lib/series-generation'
import { ruleDaysOf, variantsOnRuleDays } from '@/lib/series-pattern-words'
import {
  isStricter,
  keepHandCuts,
  sharingCut,
  type Sharing,
  type SharingCut,
} from '@/lib/sharing-strictness'
import { hasCheckIn, noCheckIn } from '@/server/check-in-kept'
import type { WriteOptions } from '@/server/core/events'
import {
  blocksSql,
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
import { createSharingFor } from '@/server/duplicate-sharing'
import { planSeriesGeneration } from '@/server/generation'
import { seriesFamilyOf } from '@/server/queries/series-family'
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
import { sharingSetMark } from '@/server/core/series-merge-sharing'
import { SERIES_STAMP } from '@/server/series-stamp'
import { resolveSharingFor } from '@/server/sharing-defaults'

// The series core (cybond-specs#37, docs/agents/mcp-core.md): create, the
// Shift-drag day series, the whole-series edit and delete. A PLAIN module,
// never 'use server' and never client-reachable: every function takes the
// caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrappers in
// src/server/actions/series.ts). Validation, the fixed guard, the
// merge-then-validate step and revalidation live here, so every caller shares
// one write path. tests/unit/server-core-boundary.test.ts enforces the boundary.

export type SeriesRow = (typeof eventSeries)['$inferSelect']
/** A series row before it is written: Postgres stamps the rest (#545). */
type PlannedSeriesRow = Omit<SeriesRow, 'createdAt' | 'updatedAt'>
type SeriesInsert = (typeof eventSeries)['$inferInsert']
type EventInsert = (typeof events)['$inferInsert']
interface SeriesSaved {
  readonly data: SeriesRow
}
interface SeriesDeleted {
  readonly data: { readonly success: boolean }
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
/** No two instants of one local date are further apart: 24 hours, or 25 where the clock falls back. */
const SAME_DAY_REACH_MS = 25 * 60 * 60 * 1000
// Sunday-first weekdays, as `extract(dow …)` and `Date#getDay()` number them.
export const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const

/** Lives in the pure `src/lib/fixed-refusals.ts`, so the client can toast it (#888). */
export { SERIES_FIXED }
/** Lives in the import-free `src/lib/refusals.ts`; the MCP write tools take it from here. */
export { SERIES_MERGED }
export const CREATE_FAILED = "Couldn't create this series. Try again."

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
  readonly tracked?: boolean
  /** The day variants the save writes, when it changes them. */
  readonly dayVariants?: readonly DayVariant[]
  readonly fills: SaveFills
  readonly zone: string
  /** What must still hold of the series row for the sharing sent, opened or closed. */
  readonly sharingHeld: readonly SQL[]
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

/** This series' occurrences that have not happened yet and are not completed. */
function futurePendingOccurrences(seriesId: string, userId: string, now: Date): SQL {
  return allOf(
    eq(events.seriesId, seriesId),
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
 * no save of their own. `onlyWhen` is the MCP mode's own condition
 * (`unlessFixed`), for "All in series" (src/server/core/series-edit.ts). Both
 * read weekdays in `zone`, the series' own: a merge takes only series of one
 * zone and none linked to Google, whose sync is the one writer of a stored
 * series' zone; no save changes it (`updateSeriesSchema` has no `timeZone`).
 */
export function sharingCarries(
  seriesId: string,
  userId: string,
  { blocks, mergedBlocks, ...cut }: SeriesCut,
  zone: string,
  now: Date,
  onlyWhen?: SQL,
) {
  const only = onlyWhen === undefined ? [] : [onlyWhen]
  const own = eq(events.seriesId, seriesId)
  const merged = allOf(
    sql`${events.seriesId} in ${seriesFamilyOf([seriesId], userId)}`,
    ne(events.seriesId, seriesId),
  )
  return [
    sharingCarry(userId, { ...cut, blocks }, zone, now, allOf(own, ...only)),
    sharingCarry(userId, { ...cut, blocks: mergedBlocks }, zone, now, allOf(merged, ...only)),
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

/** Each of `blocks` with the rows on its weekdays, read in `zone`, where `holds` is true of one of its ids. */
function rowsWithBlock(blocks: readonly BlockCut[], zone: string, holds: (id: string) => SQL) {
  return blocks.map(({ blockIds, weekdays }) => ({
    blockIds,
    rows: allOf(
      or(...blockIds.map(holds)),
      ...(weekdays.length === WEEKDAYS.length
        ? []
        : [or(...weekdays.map((weekday) => onWeekday(zone, weekday)))]),
    ),
  }))
}

/**
 * The statement that carries what a save opens (a looser level, a share
 * switched on) to the series' `upcoming` rows, none of them fixed. Each part
 * is compared on the row as the statement finds it: one that sits where the
 * series sat moves with it, and one a person made stricter stays. Only the
 * rows with a part to open are written, so the others keep their stamp. A
 * private row a Google link names is left whole: Google's own private flag is
 * stored as that level alone, so it can't be told from one the row was given
 * with its series (docs/agents/google-import.md).
 */
function openingCarry(
  upcoming: SQL,
  { from, to }: SeriesOpening,
  zone: string,
  now: Date,
): BatchItem<'pg'> {
  const { visibility, locationOff, descriptionOff, blocks } = from
  const atOldLevel = visibility === null ? null : eq(events.visibility, visibility)
  const stillUnshared = rowsWithBlock(blocks, zone, (id) => blockUnshared(events.details, id))
  const set: CarriedValues = {
    ...(atOldLevel === null
      ? {}
      : { visibility: sql`case when ${atOldLevel} then ${to} else ${events.visibility} end` }),
    ...(locationOff ? { locationVisible: true } : {}),
    ...(descriptionOff ? { descriptionVisible: true } : {}),
    ...(blocks.length === 0
      ? {}
      : {
          // No two of `blocks` name one weekday, so at most one branch is a row's.
          details: stillUnshared.reduce(
            (rest, { blockIds, rows }) =>
              sql`case when ${rows} then ${withBlocksShared(events.details, isOneOf(blockIds))} else ${rest} end`,
            sql`${events.details}`,
          ),
        }),
    updatedAt: now,
  }
  const toOpen = or(
    ...(atOldLevel === null ? [] : [atOldLevel]),
    ...(locationOff ? [eq(events.locationVisible, false)] : []),
    ...(descriptionOff ? [eq(events.descriptionVisible, false)] : []),
    ...stillUnshared.map(({ rows }) => rows),
  )
  return db
    .update(events)
    .set(set)
    .where(
      allOf(
        upcoming,
        eq(events.fixed, false),
        or(sql`${events.visibility} <> 'private'`, notLinked()),
        toOpen,
      ),
    )
}

/**
 * One UPDATE of `sharingCarries`, on the user's `rows`. It writes the sharing
 * columns alone, and only the rows still looser than `cut`, so a stricter row
 * keeps its level and its stamp. A block is matched by id, on the weekdays its
 * share was switched off, read in `zone`.
 */
function sharingCarry(
  userId: string,
  cut: Omit<SeriesCut, 'mergedBlocks'>,
  zone: string,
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
  const stillShared = rowsWithBlock(blocks, zone, (id) => blockShared(events.details, id))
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
          // No two of `blocks` name one weekday, so at most one branch is a row's.
          details: stillShared.reduce(
            (rest, { blockIds, rows }) =>
              sql`case when ${rows} then ${withBlocksUnshared(events.details, isOneOf(blockIds))} else ${rest} end`,
            sql`${events.details}`,
          ),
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

const SHARING_FIELDS = ['visibility', 'locationVisible', 'descriptionVisible'] as const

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
function variantsAsRead(read: SeriesRow['dayVariants'], planDays: readonly number[]): SQL {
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
 * `planDays` are the weekdays whose own plan the save leaves alone
 * (`variantsWrite`): a check-in may step its doses meanwhile, and nothing else
 * of it, as `seriesSharingAsRead` allows on the series' own.
 */
export function ruleAsRead(read: SeriesRule, planDays: readonly number[] = []): SQL {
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
  /** The weekdays `ruleAsRead` lets a check-in step meanwhile. */
  readonly planDays: readonly number[]
  /** The SET value, or none for a save that writes no variants. */
  readonly set: { readonly dayVariants?: DayVariant[] | SQL }
}

/**
 * The write of `sent`, a save's day variants (none when it writes none), over
 * the ones it `read`. A weekday whose blocks the save leaves as they were, or
 * drops, may have its plan stepped by a check-in meanwhile; kept blocks are
 * then written as the row holds them, so the step stands. A weekday whose
 * blocks the save writes is held to what was read.
 */
export function variantsWrite(
  read: readonly DayVariant[],
  sent: readonly DayVariant[] | undefined,
): VariantsWrite {
  const sentOn = (weekday: number) => sent?.find((variant) => variant.weekday === weekday)?.details
  const planDays = read.flatMap(({ weekday, details }) => {
    // Read as a check-in reads it: a list that does not parse is never stepped.
    if (findExerciseBlock(parseStoredDetails(details, 'series')) === null) return []
    const written = sentOn(weekday)
    return written === undefined || isDeepStrictEqual(written, details) ? [weekday] : []
  })
  if (sent === undefined) return { planDays, set: {} }
  const kept = planDays.filter((weekday) => sentOn(weekday) !== undefined)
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
  const closes = sent?.some(({ weekday, details, keepDetails }) => {
    if (keepDetails) return false
    if (details === undefined) return true
    const ids = changed && (changed.find((day) => day.weekday === weekday)?.ids ?? [])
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
 * `sharingAsRead` because a removed row's sharing did, or `fixedAnsweredAlike`
 * because a row was fixed or unfixed under the batch.
 */
export function seriesWriteFailure(err: unknown): SeriesWriteFailure {
  const cause = unwrapQueryError(err)
  return { errorName: errorName(cause), ruleChanged: sqlStateOf(cause) === RULE_CHANGED_SQLSTATE }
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
 * (src/lib/edited-marks.ts). A weekday's list is compared with the one its
 * sessions follow now: its own stored one, else the series'. A weekday sent
 * with `keepDetails` takes its stored list, or none, whatever it sends.
 */
function markedPlans({ details, dayVariants }: SentPlans, current: SeriesRow): MarkedPlans {
  const against = (stored: unknown) => (sent: readonly DetailBlock[]) =>
    markEdited(sent, parseStoredDetails(stored, 'series'))
  const ownPlanOf = (weekday: number): DetailBlock[] | undefined =>
    current.dayVariants.find((own) => own.weekday === weekday)?.details
  return {
    details: details && against(current.details)(details),
    dayVariants: dayVariants?.map(({ keepDetails, details: sent, ...rest }) => {
      const own = ownPlanOf(rest.weekday)
      const kept = keepDetails ? own : sent && against(own ?? current.details)(sent)
      return kept === undefined ? rest : { ...rest, details: kept }
    }),
  }
}

/**
 * The variants a save leaves (#932): each weekday the save names takes its
 * sent variant, or none when sent bare (the weekday alone, so its fields are
 * the series' own again); every other weekday keeps its stored one. The
 * Events row's edit dialog sends only the weekdays the person changed, so a
 * dialog opened before another weekday's variant changed puts no old one back.
 */
function mergeSentVariants(
  stored: readonly DayVariant[],
  sent: readonly DayVariant[] | undefined,
): DayVariant[] {
  if (sent === undefined) return [...stored]
  const named = new Set(sent.map((variant) => variant.weekday))
  const ownsAField = (variant: DayVariant): boolean =>
    Object.entries(variant).some(([key, value]) => key !== 'weekday' && value !== undefined)
  return [
    ...stored.filter((variant) => !named.has(variant.weekday)),
    ...sent.filter(ownsAField),
  ].sort((a, b) => a.weekday - b.weekday)
}

/**
 * `sent` with the stored Shared on each block of a weekday's own list that
 * `changed` does not name for it (`keepStoredShared`). A weekday that had no
 * list of its own had the series' blocks.
 */
function variantsKeepingShared(
  sent: readonly DayVariant[],
  stored: { readonly dayVariants: readonly DayVariant[]; readonly details: DetailBlock[] },
  changed: NonNullable<UpdateSeries['dayVariantsSharedChanged']>,
): DayVariant[] {
  return sent.map((variant) => {
    if (variant.details === undefined) return variant
    const on = ({ weekday }: { readonly weekday: number }) => weekday === variant.weekday
    const own = stored.dayVariants.find(on)?.details
    const before = own === undefined ? stored.details : parseStoredDetails(own, 'series')
    const ids = changed.find(on)?.ids ?? []
    return { ...variant, details: keepStoredShared(variant.details, before, ids) }
  })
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

/** One weekday and the fill its upcoming rows take (cybond-specs#46). */
export interface WeekdayFill {
  readonly weekday: number
  readonly fill: DayFill
}

/**
 * The series' own new title or description (#888) and the weekdays that keep
 * their own instead: each one whose variant names that field, before or after
 * the save.
 */
interface BaseFill {
  readonly fill: DayFill
  readonly besides: readonly number[]
}

/** The blocks a save stops (or, in a `SeriesOpening`, starts) sharing, and the weekdays it does so on. */
interface BlockCut {
  readonly blockIds: SharingCut['blockIds']
  readonly weekdays: readonly number[]
}

/** What a save makes stricter on a series, its blocks by weekday (`seriesCut`). */
export interface SeriesCut extends Omit<SharingCut, 'blockIds'> {
  readonly blocks: readonly BlockCut[]
  /**
   * The same blocks for the sessions left on the series merged into this one.
   * Those stand on days this series may never have run, so each goes off on
   * every weekday this series does not still share it.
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
}

/**
 * A weekday-scoped rule edit (cybond-specs#46): the weekday whose slot moved,
 * the fill its kept rows take, and the row the person edited, if any.
 */
export interface DayEdit extends WeekdayFill {
  readonly edited?: EditedOccurrence
}

/** "Every <Weekday>"'s time change as `rebuildSeriesWeekday` takes it: the variants to store too. */
export interface WeekdayRebuild extends DayEdit {
  readonly dayVariants: readonly DayVariant[]
  readonly replaceEditedPlans?: readonly string[] | undefined
}

/** Where an upcoming row stands, as the weekday-scoped rebuild reads it first. */
interface StoredSlot {
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
}

interface SeriesSlot {
  readonly startMinutes: number
  readonly durationMin: number
  readonly dayVariants: readonly DayVariant[]
}

/** One weekday's slot: its variant's own start and length, else the series'. */
function slotOn(series: SeriesSlot, weekday: number): string {
  const variant = series.dayVariants.find((v) => v.weekday === weekday)
  return `${variant?.startMinutes ?? series.startMinutes}/${variant?.durationMin ?? series.durationMin}`
}

/**
 * The weekdays whose slot (start and length) differs between two versions of
 * a series with the same base rule: a variant time added, changed or removed.
 * A variant that names the base time changes nothing.
 */
function weekdaysWithNewSlot(before: SeriesSlot, after: SeriesSlot): number[] {
  return WEEKDAYS.filter((weekday) => slotOn(before, weekday) !== slotOn(after, weekday))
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
 * Whether a save changes any variant other than `weekday`'s (cybond-specs#46):
 * a weekday-scoped rebuild plans and fills that weekday alone, so another
 * weekday's new title, description or details would never reach its rows.
 */
function otherVariantsChanged(
  before: readonly DayVariant[],
  after: readonly DayVariant[],
  weekday: number,
): boolean {
  const others = (variants: readonly DayVariant[]): DayVariant[] =>
    variants.filter((variant) => variant.weekday !== weekday)
  return !isDeepStrictEqual(others(before), others(after))
}

/** A series' title, description and variants, as a save reads them before and after. */
interface FillSource {
  readonly title: string
  readonly description?: string | null
  readonly dayVariants: readonly DayVariant[]
}

/**
 * What `weekday`'s upcoming rows take from a save (cybond-specs#46, #887): each
 * title or description whose variant key the save adds, changes or drops,
 * as the weekday now shows it (its variant's, else the series'), when that
 * differs from what it showed. The series' own new title or description is
 * `baseFills`'.
 */
function variantFill(before: FillSource, after: FillSource, weekday: number): DayFill {
  const stored = before.dayVariants.find((variant) => variant.weekday === weekday)
  const edited = after.dayVariants.find((variant) => variant.weekday === weekday)
  const title = edited?.title ?? after.title
  const description =
    edited?.description !== undefined ? edited.description : (after.description ?? null)
  const shownDescription =
    stored?.description !== undefined ? stored.description : (before.description ?? null)
  return {
    ...(edited?.title !== stored?.title && title !== (stored?.title ?? before.title)
      ? { title }
      : {}),
    ...(edited?.description !== stored?.description && description !== shownDescription
      ? { description }
      : {}),
  }
}

/**
 * Every weekday of the saved rule (`ruleDays`) a save gives a fill
 * (`variantFill`), Sunday first. A weekday the save drops from the rule takes
 * none (#888): its variant goes with it, but the rows it keeps there (fixed,
 * linked, checked in) keep the title they have.
 */
function variantFills(
  before: FillSource,
  after: FillSource,
  ruleDays: readonly number[],
): WeekdayFill[] {
  return WEEKDAYS.filter((weekday) => ruleDays.includes(weekday)).flatMap((weekday) => {
    const fill = variantFill(before, after, weekday)
    return Object.keys(fill).length > 0 ? [{ weekday, fill }] : []
  })
}

/** The weekdays whose variant names `key`, before or after a save. */
function ownedDays(before: FillSource, after: FillSource, key: keyof DayFill): number[] {
  const owns = (variants: readonly DayVariant[], weekday: number): boolean =>
    variants.some((variant) => variant.weekday === weekday && variant[key] !== undefined)
  return WEEKDAYS.filter(
    (weekday) => owns(before.dayVariants, weekday) || owns(after.dayVariants, weekday),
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
      : [{ fill: { title: after.title }, besides: ownedDays(before, after, 'title') }]
  const shown = after.description ?? null
  const description =
    shown === (before.description ?? null)
      ? []
      : [{ fill: { description: shown }, besides: ownedDays(before, after, 'description') }]
  const [titled] = title
  const [described] = description
  if (titled && described && isDeepStrictEqual(titled.besides, described.besides)) {
    return [{ fill: { ...titled.fill, ...described.fill }, besides: titled.besides }]
  }
  return [...title, ...description]
}

/** A series' sharing and variants, as a save reads them before and after. */
interface SharingSource extends Omit<Sharing, 'details'> {
  readonly details: unknown
  readonly dayVariants: readonly DayVariant[]
}

/** What `weekday`'s rows are generated with: its variant's own blocks when it has them, else the series'. */
function sharingOn(series: SharingSource, weekday: number): Sharing {
  const variant = series.dayVariants.find((v) => v.weekday === weekday)
  return { ...series, details: parseStoredDetails(variant?.details ?? series.details, 'series') }
}

/** The blocks named on each weekday, the weekdays that name the same ones together. */
function blocksByIds(
  days: readonly { readonly weekday: number; readonly blockIds: readonly string[] }[],
): BlockCut[] {
  const blocks = new Map<string, BlockCut>()
  for (const { blockIds, weekday } of days) {
    if (blockIds.length === 0) continue
    const key = JSON.stringify(blockIds)
    blocks.set(key, { blockIds, weekdays: [...(blocks.get(key)?.weekdays ?? []), weekday] })
  }
  return [...blocks.values()]
}

/**
 * What a save makes stricter (`sharingCut`), or null for nothing. Blocks are
 * compared weekday by weekday, as each weekday's rows have them, so a variant's
 * own blocks count on its weekday alone, also when the save adds or drops them.
 */
function seriesCut(before: SharingSource, after: SharingSource): SeriesCut | null {
  const cuts = WEEKDAYS.flatMap((weekday) => {
    const cut = sharingCut(sharingOn(before, weekday), sharingOn(after, weekday))
    return cut === null ? [] : [{ ...cut, weekday }]
  })
  const [first] = cuts
  if (first === undefined) return null
  const cutIds = [...new Set(cuts.flatMap(({ blockIds }) => blockIds))]
  const notShared = WEEKDAYS.map((weekday) => {
    const { details } = sharingOn(after, weekday)
    const shared = new Set(details.filter((block) => block.shared).map(({ id }) => id))
    return { weekday, blockIds: cutIds.filter((id) => !shared.has(id)) }
  })
  // The level and the two flags are the series' own: the same on every weekday.
  const { visibility, locationOff, descriptionOff } = first
  return {
    visibility,
    locationOff,
    descriptionOff,
    blocks: blocksByIds(cuts),
    mergedBlocks: blocksByIds(notShared),
  }
}

/** What a save opens, or null for nothing: a cut the other way round, weekday by weekday too. */
function seriesOpening(before: SharingSource, after: SharingSource): SeriesOpening | null {
  const from = seriesCut(after, before)
  return from === null ? null : { from, to: after.visibility }
}

/** A row standing on a day a rule edit plans, as read before its batch. */
interface StandingRow extends Omit<Sharing, 'details'> {
  readonly id: string
  readonly startAt: Date | null
  readonly details: unknown
  /** Whether a Google link names it. */
  readonly linked: boolean
}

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
  /** The rows on their days, whose sharing they took. */
  readonly read: readonly StandingRow[]
  /** Where every row near them stood: its start in epoch milliseconds, by id. */
  readonly stood: Readonly<Record<string, number>>
  /** What they share, by the day they are planned on (`localDayOf`). */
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

/** What at least one of `days` shares: a row that shares no less than this shares no less than any. */
function sharedOnAnyOf(days: readonly PlannedSharing[]): PlannedSharing {
  return {
    stricter: [...new Set(days.flatMap(({ stricter }) => stricter))],
    locationVisible: days.some(({ locationVisible }) => locationVisible),
    descriptionVisible: days.some(({ descriptionVisible }) => descriptionVisible),
    shared: [...new Set(days.flatMap(({ shared }) => shared))],
  }
}

/** `startAt`'s day on the wall clock of `zone`, as a key, and its weekday. */
function localDayOf(zone: string | null, startAt: Date) {
  const { year, month, day } = zonedWallClock(zone ?? DEFAULT_TIME_ZONE, startAt)
  return { key: `${year}-${month + 1}-${day}`, weekday: localWeekday(year, month, day) }
}

/**
 * `planned`, each row holding what a person made stricter by hand
 * (`keepHandCuts`) on any of the series' rows on its day, whatever their
 * status: one the rebuild removes, or one it keeps, which the new row then
 * stands beside (a check-in, a Google link or being completed holds a row's own
 * instant alone). "By hand" is measured against the series as it was before the
 * save, on the row's weekday. A private row a Google link names hands its level
 * on also where the series was private, for the reason `openingCarry` leaves it.
 * A save changes no zone, so days are read in the series' own on both sides.
 *
 * `read` holds the rows a planned one took its sharing from. `stood` and `days`
 * tell a row that moves onto a planned day afterwards from one that stood
 * elsewhere all along (`sharingAsRead`).
 */
async function withHandCuts(
  planned: readonly EventInsert[],
  current: SeriesRow,
  next: SeriesRow,
): Promise<PlannedRows> {
  const starts = planned.flatMap(({ startAt }) => startAt?.getTime() ?? [])
  if (starts.length === 0) return { rows: planned, read: [], stood: {}, days: {} }
  const rowsNear: StandingRow[] = await db
    .select({
      id: events.id,
      startAt: events.startAt,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: events.details,
      linked: sql<boolean>`${linked()}`,
    })
    .from(events)
    .where(
      allOf(
        eq(events.seriesId, current.id),
        eq(events.userId, current.userId),
        gte(events.startAt, new Date(Math.min(...starts) - SAME_DAY_REACH_MS)),
        lte(events.startAt, new Date(Math.max(...starts) + SAME_DAY_REACH_MS)),
      ),
    )
  const standing = rowsNear.flatMap((row) => {
    if (row.startAt === null) return []
    const { key, weekday } = localDayOf(current.timeZone, row.startAt)
    return [{ row, key, at: row.startAt.getTime(), before: sharingOn(current, weekday) }]
  })
  const read = new Set<StandingRow>()
  const days: Record<string, PlannedSharing> = {}
  const rows = planned.map((row) => {
    if (!row.startAt) return row
    const day = localDayOf(current.timeZone, row.startAt)
    const sameDay = standing.filter(({ key }) => key === day.key)
    const sharing = sameDay.reduce(
      (kept, { row: old, before }) => {
        read.add(old)
        const held = keepHandCuts({ ...old, details: storedBlockShares(old.details) }, before, kept)
        return old.linked && old.visibility === 'private'
          ? { ...held, visibility: old.visibility }
          : held
      },
      sharingOn(next, day.weekday),
    )
    days[day.key] = plannedSharing(sharing)
    if (sameDay.length === 0) return row
    const { visibility, locationVisible, descriptionVisible, details } = sharing
    // No mark goes along, as in generation: a rebuilt session is nobody's own edit
    // yet, and a marked dose would stand still at every check-in.
    return {
      ...row,
      visibility,
      locationVisible,
      descriptionVisible,
      details: dropMarks(details),
    }
  })
  const stood = Object.fromEntries(standing.map(({ row, at }) => [row.id, at]))
  return { rows, read: [...read], stood, days }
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

/**
 * Whether an `events` row is no longer where it stood when `withHandCuts` read
 * the rows near the planned ones, or was not among them, and now stands on a
 * planned day sharing less than the row planned there in any part. Starts are
 * compared, not days, so a row that has not moved never counts, whatever it
 * shares and wherever it stands. To the millisecond, as a `Date` holds them.
 * A CASE, for its order: the day is read only for a moved row that shares less
 * than some planned day, so a stored zone Postgres refuses stops no other save.
 */
function movedOntoStricter(zone: string, { stood, days }: PlannedRows): SQL {
  const at = sql`floor(extract(epoch from ${events.startAt}) * 1000)::text`
  const moved = sql`${at} is distinct from ${JSON.stringify(stood)}::jsonb ->> ${events.id}::text`
  const onSomeDay = sql`${JSON.stringify(sharedOnAnyOf(Object.values(days)))}::jsonb`
  // The day as `localDayOf` writes its key.
  const planned = sql`(${JSON.stringify(days)}::jsonb -> to_char(${events.startAt} at time zone ${zone}, 'FMYYYY-FMMM-FMDD'))`
  return sql`case when ${moved} and ${sharesLess(onSomeDay)} then ${sharesLess(planned)} end`
}

/**
 * Fails a rebuild's batch, as `ruleWriteHeld` does, when the sharing of a row
 * `planned.read` holds has changed since, or a stricter row has moved onto a
 * planned day (`movedOntoStricter`), so the planned rows are never written
 * without it. It goes right before the DELETE, which takes the `removable` rows
 * that match `scope`, and locks every row `removable` as it starts: an edit made
 * to one meanwhile either is seen here or waits for the save. Not `scope` alone:
 * a row it leaves out, unlocked, could still move into it before the DELETE
 * looks. A row that turns `removable` only later is not compared. Each row is
 * compared as locked, so an edit the lock waited for counts. A planned day is
 * always in `scope`, so only a changed row is held against it.
 * In id order, as a day check-in locks its events (`lockEvents`), so the two
 * wait for each other and never deadlock over these rows. A row the DELETE does
 * not take, removed or kept, passes, and so does one where only a dose a
 * check-in steps moved: a planned row takes the plan of the series.
 */
function sharingAsRead(
  removable: SQL,
  scope: readonly (SQL | undefined)[],
  zone: string,
  planned: PlannedRows,
): BatchItem<'pg'> {
  const asRead = Object.fromEntries(
    planned.read.map(({ id, visibility, locationVisible, descriptionVisible, details }) => [
      id,
      { visibility, locationVisible, descriptionVisible, details },
    ]),
  )
  const sent = sql`${JSON.stringify(asRead)}::jsonb -> ${events.id}::text`
  const stored = sql`jsonb_build_object('visibility', ${events.visibility}, 'locationVisible', ${events.locationVisible}, 'descriptionVisible', ${events.descriptionVisible}, 'details', ${events.details})`
  const changed = sql`${withoutSteppedDetails(sent)} <> ${withoutSteppedDetails(stored)}`
  const standing = db
    .select({
      changed: sql<boolean>`${allOf(changed, ...scope)}`.as('changed'),
      arrived: sql<boolean>`${movedOntoStricter(zone, planned)}`.as('arrived'),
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

/**
 * Whether `row` stands where the stored rule generates it (cybond-specs#46): a
 * timed row on one of the rule's days, at that weekday's slot (its variant's
 * start and length, else the series'), resolved as generation resolves it
 * (`wallClockToUtc`, `slotEnd`). A row moved on its own does not.
 */
function onStoredSlot(series: SeriesRow, row: StoredSlot): boolean {
  if (row.startAt === null || row.endAt === null || row.allDay) return false
  const zone = series.timeZone ?? DEFAULT_TIME_ZONE
  const day = zonedWallClock(zone, row.startAt)
  const weekday = localWeekday(day.year, day.month, day.day)
  if (series.freq === 'weekly' && series.weekdays?.includes(weekday) !== true) return false
  const variant = series.dayVariants.find((v) => v.weekday === weekday)
  const startMinutes = variant?.startMinutes ?? series.startMinutes
  const hour = Math.floor(startMinutes / MINUTES_PER_HOUR)
  const minute = startMinutes % MINUTES_PER_HOUR
  const start = wallClockToUtc(zone, day.year, day.month, day.day, hour, minute, 0, 0)
  const end = slotEnd(zone, day, hour, minute, variant?.durationMin ?? series.durationMin, start)
  return row.startAt.getTime() === start.getTime() && row.endAt.getTime() === end.getTime()
}

/**
 * Whether every row the rebuild's DELETE would remove on any weekday
 * (`removable`), and the edited row itself, stands on its stored slot
 * (`onStoredSlot`). A removable row that does not was moved on its own: to
 * another weekday a weekday-scoped DELETE would miss it, onto the edited
 * weekday it would remove it. An edited row that does not may have come from
 * another weekday, which then needs its occurrence back. Either way only the
 * whole rebuild is safe. Kept rows (fixed on their own, linked, checked in)
 * are never read: they keep their time whichever rebuild runs.
 */
async function upcomingOnPattern(
  current: SeriesRow,
  userId: string,
  removable: SQL,
  edited: EditedOccurrence | undefined,
): Promise<boolean> {
  const editedRow =
    edited === undefined
      ? undefined
      : allOf(eq(events.id, edited.id), eq(events.userId, userId), eq(events.seriesId, current.id))
  const rows = await db
    .select({ startAt: events.startAt, endAt: events.endAt, allDay: events.allDay })
    .from(events)
    .where(editedRow === undefined ? removable : allOf(or(removable, editedRow)))
  return rows.every((row) => onStoredSlot(current, row))
}

/** The row's start falls on `weekday` (0 = Sunday) on the wall clock of `zone`. */
export function onWeekday(zone: string, weekday: number): SQL {
  return sql`extract(dow from (${events.startAt} at time zone ${zone})) = ${weekday}`
}

/** The row's start falls on any day but `weekday` on the wall clock of `zone` (#888). */
function offWeekday(zone: string, weekday: number): SQL {
  return sql`extract(dow from (${events.startAt} at time zone ${zone})) <> ${weekday}`
}

/**
 * The UPDATEs a save's fills make, read on the wall clock of `zone`. One per
 * weekday fill (cybond-specs#46, #887): the `upcoming` rows on that weekday
 * take its title or description. Fixed and linked rows too, as "Every
 * <Weekday>" fills them: a fill moves nothing. A row a check-in names only
 * when `daysFillCheckedIn` ("Every <Weekday>"): an Events-page save leaves it
 * as it is (#903, owner ruling: "Skip checked-in rows"). Then one per base
 * fill (#888): the `upcoming` rows no check-in names, on every weekday but
 * those that keep their own, take the series' new title or description.
 */
function fillWrites(upcoming: SQL, zone: string, fills: SaveFills, now: Date) {
  const unchecked = fills.daysFillCheckedIn ? [] : [noCheckIn()]
  const days = fills.days
    .filter(({ fill }) => Object.keys(fill).length > 0)
    .map(({ weekday, fill }) =>
      db
        .update(events)
        .set({ ...fill, updatedAt: now })
        .where(allOf(upcoming, ...unchecked, onWeekday(zone, weekday))),
    )
  const base = fills.base.map(({ fill, besides }) =>
    db
      .update(events)
      .set({ ...fill, updatedAt: now })
      .where(allOf(upcoming, noCheckIn(), ...besides.map((day) => offWeekday(zone, day)))),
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
    // Generation reads each weekday's overrides (cybond-specs#46).
    dayVariants: (data.dayVariants ?? []).map((variant) => withVariantDetails(variant, dropMarks)),
    slots: [],
    mergedIntoId: null,
  }
}

/** Not compared (#646): the id is the read's own condition, and a sweep moves the mark. */
const NOT_THE_CREATE: ReadonlySet<string> = new Set(['id', 'generatedThrough'])

/**
 * The series a failed create's batch stored after all (#646), or undefined.
 * neon-http can lose a batch's reply after it committed, and a retry under the
 * client's id meets that row: its INSERT conflicts on the key, and the whole
 * batch, occurrences included, rolls back. The row is read by id AND owner, so
 * another user's series under that id is never read, and it counts only when
 * every column the create sets still matches the planned row; any other row,
 * or a read that fails too, leaves the create failed.
 */
async function storedCreate(planned: PlannedSeriesRow): Promise<SeriesRow | undefined> {
  try {
    const [stored] = await db
      .select()
      .from(eventSeries)
      .where(and(eq(eventSeries.id, planned.id), eq(eventSeries.userId, planned.userId)))
      .limit(1)
    if (!stored) return undefined
    const same = Object.entries(planned).every(
      ([key, value]) =>
        NOT_THE_CREATE.has(key) || isDeepStrictEqual(stored[key as keyof SeriesRow], value),
    )
    return same ? stored : undefined
  } catch {
    // The create's own failure is the one logged.
    return undefined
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
 */
async function createAndGenerate(
  userId: string,
  data: CreateSeries,
  anchor: Date | null,
  startMark: Date | null,
  window: GenerationWindow,
  now: Date,
): Promise<SeriesResult> {
  const planned = await newSeriesRow(userId, data, anchor, startMark)

  let series: SeriesRow | undefined
  try {
    const plan = await planSeriesGeneration(planned, now, window)
    const [[inserted]] = await db.batch([
      db
        .insert(eventSeries)
        .values({ ...planned, generatedThrough: plan.generatedThrough })
        .returning(),
      ...(plan.rows.length > 0 ? [db.insert(events).values(plan.rows)] : []),
    ])
    series = inserted
  } catch (err) {
    series = await storedCreate(planned)
    if (!series) {
      // The name only: a driver error holds the statement and its bound values.
      logger.error(
        { userId, seriesId: planned.id, errorName: errorName(unwrapQueryError(err)) },
        'Series create failed',
      )
      return { error: CREATE_FAILED }
    }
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
    resolveGenerationWindow(now),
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
 * with no check-in is deleted as before. Not scoped to a weekday: a
 * weekday-scoped edit detaches them on every weekday. The row an "Every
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
 * ones. A weekday-scoped rebuild also removes the rows past
 * the series' end on every weekday (#888), as the whole rule's would: a
 * mid-day `until` can leave one there.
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
 *
 * A session plan edited by hand goes to the row planned on its day, or the edit
 * writes nothing and names the sessions (`carryEditedPlans`, #1152).
 */
async function editRule(
  userId: string,
  current: SeriesRow,
  values: Partial<SeriesInsert>,
  editWindow: GenerationWindow,
  now: Date,
  day: DayEdit | undefined,
  fills: SaveFills,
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
    const end = next.until
    // A weekday-scoped rebuild removes that weekday's rows alone, and every
    // weekday's past the end (#888), unless a row was moved on its own or the
    // series has no stored mark to stop at: then the whole rule is rebuilt.
    const weekday = day?.weekday
    const dayScope =
      weekday === undefined
        ? []
        : [
            end === null
              ? onWeekday(zone, weekday)
              : or(onWeekday(zone, weekday), gt(events.startAt, end)),
          ]
    // The edited row is moved by its own statement below, never removed.
    const spared = edited === undefined ? [] : [ne(events.id, edited.id)]
    // Kept on every rebuild: linked and checked-in rows, and fixed ones unless the series is.
    const unlocked = current.fixed ? [notLinked()] : [eq(events.fixed, false), notLinked()]
    const unkept = [...unlocked, noCheckIn()]
    const removable = allOf(upcoming, ...unkept, ...spared)
    const scoped =
      weekday !== undefined &&
      current.generatedThrough !== null &&
      (await upcomingOnPattern(current, userId, removable, edited))
    const scope = scoped ? dayScope : []
    const removed = allOf(upcoming, ...unkept, ...scope, ...spared)
    const stale =
      next.fixed === current.fixed ? null : allOf(upcoming, eq(events.fixed, current.fixed))
    const lead = next.remindMinutesBefore ?? null
    const staleLead =
      lead === (current.remindMinutesBefore ?? null)
        ? null
        : allOf(upcoming, sql`${events.remindMinutesBefore} is distinct from ${lead}`)
    const fixedRows = importedFixedRows(userId)
    const [skipSlots, keptStartAtMs, spans] = await Promise.all([
      importedSkipSlots(userId, fixedRows),
      linkedStartsAfter(userId, seriesId, now),
      importedAllDaySpans(fixedRows),
    ])
    // The other weekdays keep their rows, so a scoped rebuild plans no further
    // than the stored mark and never moves it past: the sweep still owes every
    // weekday what lies beyond it, and plans this one there with the rest.
    const stored = scoped ? current.generatedThrough : null
    const bounded =
      stored === null
        ? editWindow
        : {
            from: editWindow.from,
            to: new Date(
              Math.min(editWindow.to.getTime(), stored.getTime() + MARK_INCLUSIVE_OFFSET_MS),
            ),
          }
    const window = await reachingOwnPlans(current, removed, bounded)
    const plan = await planSeriesGeneration(next, now, window, {
      skipFixedDays: true,
      skipStartedDay: true,
      replacing: { after: now, keepFixed: !current.fixed, keptStartAtMs },
      skipStartAtMs: skipSlots.get(seriesId),
      skipLocalDays: skippedDays(current.timeZone, skipSlots.get(seriesId)),
      keptAllDaySpans: spans.get(seriesId),
      onlyWeekday: scoped ? weekday : undefined,
    })
    const mark = stored === null || plan.generatedThrough < stored ? plan.generatedThrough : stored
    // The edited row stands on its day at its new time: no planned row beside it.
    const planned =
      edited === undefined
        ? plan.rows
        : plan.rows.filter(
            (row) =>
              !row.startAt ||
              localDayKeys(current.timeZone, [row.startAt.getTime(), edited.startAt.getTime()])
                .size > 1,
          )
    const plannedRows = await withHandCuts(planned, current, next)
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
      planned: plannedRows.rows,
      goes,
      removable,
      agreed,
    })
    if ('refusal' in plans) return plans.refusal
    // A row at a start and lead that stand is rewritten, not replaced, so a
    // reminder already pushed for it does not go out again (cybond-specs#5).
    // Split after the hand cuts, so a kept row holds them as an inserted one does.
    const ownRows = allOf(eq(events.userId, userId), eq(events.seriesId, seriesId), ...spared)
    const { kept, inserts } = await keepRemindedRows(plans.rows, ownRows, now)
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
      end === null ? null : allOf(upcoming, ...detachable, gt(events.startAt, end), ...spared)
    // A save that un-fixes the series frees the rows it detaches too (#882): a
    // fixed series' rows are fixed by it alone, so none is left a fixed one-off.
    const detach = { seriesId: null, ...(current.fixed && !next.fixed ? { fixed: false } : {}) }
    const variants = variantsWrite(current.dayVariants, values.dayVariants)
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
        .returning(),
      // The commit point (#851): a rule, or a field or sharing the planned rows
      // are given, edited since `current` was read fails the batch here, before
      // any occurrence write, and rolls it all back.
      ruleWriteHeld(seriesId, userId),
      ...plans.held,
      ...(Object.keys(plannedRows.days).length > 0
        ? [sharingAsRead(removable, scope, zone, plannedRows)]
        : []),
      db.delete(events).where(replaced),
      ...(fills.cut ? sharingCarries(seriesId, userId, fills.cut, zone, now) : []),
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
      ...(fills.opening ? [openingCarry(upcoming, fills.opening, zone, now)] : []),
      // After the sharing carries, so they never widen what this writes, and
      // before the `fixed` one, which the condition reads. Under the DELETE's own
      // condition: a row completed, fixed, linked or checked in since the plan's
      // read stays as it is, alone on its slot.
      ...kept.map(({ id, row }) =>
        db
          .update(events)
          .set(rewrittenRow(row, now))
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
      ...(inserts.length > 0 ? [db.insert(events).values([...inserts])] : []),
      // The edited row moves whatever kept it from the DELETE: fixed (the
      // caller's allowFixed), linked, checked in or past (cybond-specs#46).
      ...(edited === undefined
        ? []
        : [
            db
              .update(events)
              .set({
                ...fill,
                startAt: edited.startAt,
                endAt: edited.endAt,
                reminderSentAt: rearmedReminderSentAt(events.startAt, edited.startAt),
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
      ...fillWrites(upcoming, zone, fills, now),
      ...sharingMarks(userId, current, values),
    ])
    // A series gone since the read with no rows planned: the UPDATE matched
    // nothing. With rows, the series FK refuses the INSERT and the batch throws.
    return updated ? { data: updated } : { error: NOT_FOUND }
  } catch (err) {
    logger.error({ userId, seriesId, ...seriesWriteFailure(err) }, 'Series rule edit failed')
    return { error: OCCURRENCES_UPDATE_ERROR }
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
 * lands beside such an edit. Sharing sent is written only while `sharingHeld`
 * holds, so a series made stricter since the read stays so, and one opened since
 * is not left open by a save that sends it closed.
 */
async function carryToOccurrences(
  userId: string,
  read: SeriesRow,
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
          change.sharingHeld,
        ),
      )
      .returning()
    const carried =
      change.fixed !== undefined || change.lead
        ? [db.update(events).set(carriedOccurrenceValues(now, change)).where(upcoming)]
        : []
    const retracked =
      change.tracked === undefined ? [] : [trackedCarry(seriesId, userId, change.tracked, now)]
    const unshared = cut ? sharingCarries(seriesId, userId, cut, change.zone, now) : []
    const opened = opening ? [openingCarry(upcoming, opening, change.zone, now)] : []
    const filled = fillWrites(upcoming, change.zone, change.fills, now)
    const [[updated]] = await db.batch([
      seriesWrite,
      ruleWriteHeld(seriesId, userId),
      // Before the `fixed` carry, so a row counts as fixed as it stood.
      ...opened,
      ...carried,
      ...retracked,
      // Either order of these two writes the same rows: the cut reads and sets
      // the sharing columns alone, the fills a title and a description, and
      // neither moves the start whose weekday both may match on.
      ...unshared,
      ...filled,
      ...sharingMarks(userId, read, values),
    ])
    return updated ? { data: updated } : { error: NOT_FOUND }
  } catch (err) {
    logger.error(
      { userId, seriesId, ...seriesWriteFailure(err) },
      'Series occurrences update failed',
    )
    return { error: OCCURRENCES_UPDATE_ERROR }
  }
}

/** Validates `input` and edits one whole series, only when `userId` owns it. */
export async function updateSeriesFor(userId: string, input: unknown): Promise<SeriesResult> {
  const parsed = updateSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const {
    id,
    usesGear,
    detailsSharedChanged,
    dayVariantsSharedChanged,
    replaceEditedPlans,
    ...sent
  } = parsed.data

  const [current] = await db.select().from(eventSeries).where(ownSeriesRow(id, userId)).limit(1)

  if (!current) return { error: NOT_FOUND }
  // cybond-specs#57: a merged-away series keeps its past; changes go to the merged series.
  if (current.mergedIntoId) return { error: SERIES_MERGED }

  // A form's blocks keep the stored Shared where the person did not change it.
  const storedDetails = parseStoredDetails(current.details, 'series')
  const fields = {
    ...sent,
    ...(sent.details === undefined
      ? {}
      : { details: keepStoredShared(sent.details, storedDetails, detailsSharedChanged) }),
    ...(sent.dayVariants === undefined || dayVariantsSharedChanged === undefined
      ? {}
      : {
          dayVariants: variantsKeepingShared(
            sent.dayVariants,
            { ...current, details: storedDetails },
            dayVariantsSharedChanged,
          ),
        }),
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
  // changes no plan would read as one that does.
  const sentPlans = markedPlans(fields, current)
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
    // Sent variants are merged by weekday over the stored ones (#932,
    // `mergeSentVariants`) and checked as sent; stored ones on a day the merged
    // rule no longer runs are dropped, not refused (cybond-specs#46).
    dayVariants: mergeSentVariants(
      variantsOnRuleDays(
        current.dayVariants,
        fields.freq ?? current.freq,
        fields.weekdays ?? (freqChanging ? null : current.weekdays) ?? [],
      ),
      sentPlans.dayVariants,
    ),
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
  const ruleChanged =
    merged.freq !== current.freq ||
    !weekdaysEqual(merged.weekdays, current.weekdays) ||
    numOrNull(merged.dayOfMonth) !== numOrNull(current.dayOfMonth) ||
    numOrNull(merged.nthOrdinal) !== numOrNull(current.nthOrdinal) ||
    numOrNull(merged.nthWeekday) !== numOrNull(current.nthWeekday) ||
    numOrNull(merged.month) !== numOrNull(current.month) ||
    merged.startMinutes !== current.startMinutes ||
    merged.durationMin !== current.durationMin ||
    !untilEqual(merged.until, current.until)

  // A variant's own start or length is a rule change too (cybond-specs#46):
  // the weekdays whose slot moved, with the base rule as stored.
  const newSlotDays = ruleChanged ? [] : weekdaysWithNewSlot(current, merged)
  const rebuild = ruleChanged || newSlotDays.length > 0

  // Fixed guard (cybond-specs#9), the series twin of updateEvent's: a fixed
  // series' rule cannot change unless the SAME call clears fixed (the dialog's
  // "turn Fixed off, then edit Repeat" save). Cy has no series tool.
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
  const fills: SaveFills = {
    days: dayFills,
    base: baseFills(current, merged),
    daysFillCheckedIn: false,
    replaceEditedPlans,
    cut: seriesCut(current, saved),
    opening: seriesOpening(current, saved),
  }
  const [weekday] = newSlotDays
  const scoped =
    weekday !== undefined &&
    newSlotDays.length === 1 &&
    Object.keys(changedFill).length === 0 &&
    !otherVariantsChanged(current.dayVariants, merged.dayVariants, weekday)
  let updated: SeriesRow
  if (rebuild) {
    // Scoped, no other weekday's variant changed: `fills` names this one at most.
    const day = scoped
      ? { weekday, fill: dayFills.find((dayFill) => dayFill.weekday === weekday)?.fill ?? {} }
      : undefined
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
    }
    const values = { ...fillValues, ...ruleValues }
    const edited = await editRule(
      userId,
      current,
      values,
      editWindow,
      now,
      day,
      fills,
      sentPlans.details === undefined,
    )
    if ('error' in edited) return edited
    updated = edited.data
  } else {
    // No rule change, so no rule column is written back from the read: an
    // "All in series" move or an "Every <Weekday>" edit since then stands
    // (#922). The variants alone may change here (a title, a description or
    // details), and are written guarded (`carryToOccurrences`).
    const variantsChanged = !isDeepStrictEqual(merged.dayVariants, current.dayVariants)
    const values: PgUpdateSetSource<typeof eventSeries> = {
      ...fillValues,
      ...(sentPlans.details !== undefined && changedFill.details !== undefined
        ? { details: blocksKeepingShared(sentPlans.details, detailsSharedChanged) }
        : {}),
    }
    const sentSharing = { ...fields, details: sentPlans.details }
    const sharingHeld = [
      ...sharingOpensAsRead(current, sentSharing, detailsSharedChanged),
      ...sharingStaysClosed(current, sentSharing, detailsSharedChanged),
      // Changed ones are written only over those read (`ruleAsRead`).
      ...(variantsChanged
        ? []
        : variantsStayClosed(current, fields.dayVariants, dayVariantsSharedChanged)),
    ]
    if (
      fixedChanged ||
      reminderChanged ||
      trackedChanged ||
      variantsChanged ||
      dayFills.length > 0 ||
      fills.base.length > 0 ||
      fills.cut !== null ||
      fills.opening !== null ||
      sharingHeld.length > 0
    ) {
      const carriedSave = await carryToOccurrences(userId, current, values, now, {
        dayVariants: variantsChanged ? merged.dayVariants : undefined,
        fixed: fixedChanged ? merged.fixed : undefined,
        lead: reminderChanged ? { value: merged.remindMinutesBefore ?? null } : undefined,
        tracked: trackedChanged ? merged.tracked : undefined,
        fills,
        sharingHeld,
        zone: current.timeZone ?? DEFAULT_TIME_ZONE,
      })
      if ('error' in carriedSave) return carriedSave
      updated = carriedSave.data
    } else {
      const write = db
        .update(eventSeries)
        .set({ ...values, updatedAt: SERIES_STAMP })
        .where(standingSeriesRow(id, userId))
        .returning()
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
 * fixed rows too); revalidation is the caller's.
 */
export async function rebuildSeriesWeekday(
  userId: string,
  current: SeriesRow,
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
  }
  return editRule(userId, current, values, editWindow, now, change, fills)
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
        kind === 'edit'
          ? or(fixedOnItsOwn, linked(), hasCheckIn())
          : or(fixedOnItsOwn, hasCheckIn()),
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
 */
export async function deleteSeriesFor(
  userId: string,
  input: unknown,
  options: WriteOptions = {},
): Promise<DeleteSeriesResult> {
  const parsed = deleteSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { id, mode } = parsed.data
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
  // on neon-http) that first locks the series row (#447). The sweep's guarded
  // write UPDATEs that row before it inserts (`writeGuardedGenerations`), so it
  // either committed first, and the occurrences' DELETE removes its rows, or it
  // waits for the batch and then finds no row to claim. Two separate DELETEs
  // let a sweep insert between them, and the series row's delete unlinked its
  // rows into one-offs. Past/completed rows are untouched either way.
  const removeSeries = () => db.delete(eventSeries).where(series).returning({ id: eventSeries.id })
  const removeWithFuture = async () => {
    const [locked, upcomingRemoved, removed] = await db.batch([
      db.select({ id: eventSeries.id }).from(eventSeries).where(seriesRow).for('update'),
      db.delete(events).where(occurrences).returning({ id: events.id }),
      removeSeries(),
    ])
    // Only the caller's own series row is locked: rows taken from a series the
    // caller does not own are not a partial delete of theirs.
    return { upcomingRemoved: locked.length > 0 ? upcomingRemoved : [], removed }
  }
  let deleted: { id: string }[]
  // The upcoming occurrences the batch removed: none for "keep".
  let upcomingRemoved: { id: string }[] = []
  try {
    if (mode === 'deleteFuture') {
      const batch = await removeWithFuture()
      upcomingRemoved = batch.upcomingRemoved
      deleted = batch.removed
    } else {
      deleted = await removeSeries()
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
  logger.info({ userId, seriesId: id, mode }, 'Series deleted')
  return { data: { success: true } }
}
