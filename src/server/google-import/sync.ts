// Google Calendar import (cybond-specs#44): one calendar's sync run. A plain
// server-only module, never 'use server' and never client-reachable: it takes
// the caller's `userId`, and every read and write below is scoped by it. The
// decisions are plan.ts's (pure); this file claims the lease, lists Google,
// reads the state, and sends every write as ONE `db.batch` (neon-http runs it
// as one transaction, all or nothing). State machine: docs/agents/google-import.md.
import { randomUUID } from 'node:crypto'
import {
  and,
  between,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { checkIns, events, eventSeries, googleEventLinks, googleImportCalendars } from '@/db/schema'
import {
  DESELECTED_ETAG,
  FIRST_SYNC_PAST_DAYS,
  MAX_IMPORT_ERROR_LENGTH,
  SYNC_LEASE_EXPIRED_ERROR,
  googleCalendarColor,
  nextStoredSummary,
  type GoogleImportSummary,
} from '@/lib/google-import'
import { providerOf, type CalendarProvider } from '@/lib/calendar-provider'
import { unwrapQueryError } from '@/lib/db-errors'
import { HTTP_FORBIDDEN, HTTP_TOO_MANY_REQUESTS, HTTP_UNAUTHORIZED } from '@/lib/google-error'
import { MAPPER_VERSION, mapGoogleRecurrence } from '@/lib/google-rrule'
import { importErrorFields } from '@/lib/import-error'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import type { KeptSpan } from '@/lib/series-generation'
import { applyChoices, mapChoices } from '@/lib/session-sharing'
import { seriesOccurrenceStarts } from '@/lib/wall-clock-shift'
import { occurrenceAt, planSeriesGeneration, type GenerationPlan } from '@/server/generation'
import {
  absentLinks,
  eventFields,
  fallbackExpansions,
  generationOptions,
  holdsListed,
  instantOf,
  listedWhole,
  matchKey,
  needsAdoptionList,
  needsRemap,
  needsSlot,
  needsUidBackfill,
  planSync,
  revivedLinks,
  FIRST_TIME_WALK_MS,
  seriesMatchKey,
  RDATE_ETAG,
  seriesTimes,
  uidKey,
  uidKeyOf,
  withDonors,
  withGenerations,
  withinFloor,
  type Adoption,
  type DonorLink,
  type FetchedExpansion,
  type LinkRow,
  type SeriesSharing,
  type SyncPlan,
  type SyncState,
  type TargetEvent,
} from '@/server/google-import/plan'
import { hasCheckIn, noCheckIn } from '@/server/check-in-kept'
import { ruleAsRead, type SeriesRule } from '@/server/core/series'
import { readerFor, type CalendarEvents, type CalendarReader } from '@/server/google-import/reader'
import { allDaySpan, startsOrLastsPast } from '@/server/google-import/released-starts'
import { notLinked } from '@/server/google-import/skip-slots'
import { lockPerson } from '@/server/person-lock'
import { rearmedReminderSentAt } from '@/server/reminder-rearm'
import { keepRemindedRows, rewrittenRow, type KeptRow, type RowSplit } from '@/server/reminder-rows'
import { SERIES_STAMP } from '@/server/series-stamp'
import {
  countedSessions,
  sharingChoicesOf,
  storedSessionsOf,
  storeReadDates,
} from '@/server/sharing-choice-rows'
import type {
  GoogleCalendarListEntry,
  GoogleEvent,
} from '@/server/services/impl/google-calendar-read'

/**
 * The longest one run holds a calendar: past it, another run may claim it. A
 * round passes a shorter lease, ending when its own time does (runs.ts), so a
 * run its function cannot finish frees the calendar soon after (#407, #411).
 */
export const SYNC_LEASE_MS = 10 * 60_000
/** A calendar with no zone of its own reads all-day dates in UTC. */
const FALLBACK_TIME_ZONE = 'UTC'
const MS_PER_DAY = 86_400_000
/** Rows per multi-row INSERT, well under Postgres' bound-parameter limit. */
const INSERT_CHUNK = 500
/**
 * The most released meetings one run looks up in its calendar (#377 adoption):
 * one Google list each. A page that reaches it lists the calendar in full
 * instead (`run`), so the donor read moves every deselected link at once.
 */
export const MAX_ADOPTIONS_PER_RUN = 25
/**
 * The released links one adoption read takes, oldest first: room for meetings
 * released in several calendars (one link each) beside the cap's distinct ones.
 */
export const ADOPT_ROWS_PER_READ = MAX_ADOPTIONS_PER_RUN * 4
/**
 * How old a release must be, by the run's `now`, before the adoption cursor may
 * pass it (#377, overlapping rounds). A release is stamped with its run's `now`
 * but lands only when that run's batch commits, and the batch's guard holds only
 * while the run's lease is live (`sync_locked_until > now()`), at most
 * `SYNC_LEASE_MS` after its claim, which follows its `now`. So a release stamped
 * at or before `now - ADOPT_SETTLE_MS` committed before this run began, and the
 * read sees it; a newer one may still be in flight. Twice the lease leaves a
 * lease of slack for the gap between a run's `now` and its claim, its batch's
 * commit, and clock skew between app instances. One clock's offset cancels: the
 * stamp and this bound read the app's clock, the lease and its guard the database's.
 */
export const ADOPT_SETTLE_MS = 2 * SYNC_LEASE_MS
/** The lowest uuid: a cursor at (t, NIL_UUID) passes nothing released at `t`. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
/**
 * The link states elsewhere that own a Google item (one import per item per
 * person), in every run, unless the link is released (#377). `active` and
 * `detached` hold their row; an unreleased `suppressed` link is a row the person
 * deleted in Cybond (or a first-sync match), and that delete must stick, so a
 * copy in another calendar never brings it back, through an adoption, a 410
 * resync or a backfill list alike. A link Google's delete freed is released
 * (`applyDelete`, `retireChildren`) and owns nothing, so a move comes in.
 * docs/agents/google-import.md.
 */
const OWNING_STATES = ['active', 'detached', 'suppressed'] as const
/**
 * Postgres' SQLSTATE for division_by_zero: only the lease guard's `1 / count(*)`
 * with no row, in front of every write of the batch, raises it.
 */
const DIVISION_BY_ZERO = '22012'
/**
 * Postgres' SQLSTATE for invalid_argument_for_logarithm: a later guard's `ln` of
 * zero, a donor move's `ln(count(*))` with no row (#377), a kind change's
 * spared-row check (#399) (#407 review) or the series commit point (#401 m5).
 * Its own code, so a world changed since the read is never read as the lease
 * guard's: that ran first and passed, so the lease was live when the batch ran.
 */
const LATER_GUARD_MISSED = '2201E'
/** A series update the run never read: a plan bug, failing the run before any write (#401 m5). */
const UNREAD_SERIES = 'A series update names a series the run did not read'
/** The error name a run that outlived its own lease logs (`SYNC_LEASE_EXPIRED_ERROR`'s, #407). */
const LEASE_EXPIRED_NAME = 'LeaseExpired'
const HTTP_CLIENT_ERROR = 400
const HTTP_SERVER_ERROR = 500
/**
 * Statuses an adoption lookup never skips (#744): the grant, a permission or a
 * rate limit is the whole calendar's problem, so the run fails and retries all.
 */
const RUN_FAILING_STATUSES: ReadonlySet<number> = new Set([
  HTTP_UNAUTHORIZED,
  HTTP_FORBIDDEN,
  HTTP_TOO_MANY_REQUESTS,
])

export type SyncOutcome =
  | { readonly kind: 'skipped' }
  | { readonly kind: 'synced'; readonly summary: GoogleImportSummary }
  | { readonly kind: 'failed'; readonly error: string }
  /**
   * The guard found the lease another run's or freed (a Restore, a disconnect),
   * or the calendar deselected; or a later guard missed (2201E: a donor move's
   * miss, a kind change's spared row); or the LeaseExpired record failed. A run
   * that outlived its own lease is otherwise `failed` with
   * `SYNC_LEASE_EXPIRED_ERROR` (#407 review).
   */
  | { readonly kind: 'lost-lease' }

/** A stage name for `last_error`: where the run stopped, never what it read. */
type Stage = 'list' | 'resync' | 'read' | 'expand' | 'plan' | 'generate' | 'write'

/** Outlook listed nothing for a calendar whose imported events still stand. */
class EmptyListError extends Error {
  override readonly name = 'EmptyList'
}

/** What an empty list records; the next run that finds the same believes it (cybond-specs#62). */
const EMPTY_LIST_ERROR = 'list:EmptyList'

/** The run failed at `stage`; `cause` is never logged or stored, only its class name. */
class StageError extends Error {
  constructor(
    readonly stage: Stage,
    readonly original: unknown,
  ) {
    super(stage)
  }
}

async function at<T>(stage: Stage, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    throw new StageError(stage, err)
  }
}

/**
 * The class name stored and logged for a failure, nothing else of it. drizzle
 * wraps a failed statement in DrizzleQueryError, whose own name is the bare
 * `Error`, so its cause's class (the driver's, e.g. `NeonDbError`) is used.
 */
function failureName(err: unknown): string {
  return errorName(unwrapQueryError(err))
}

/** The Postgres SQLSTATE of a failure, if it carries one. */
function sqlState(err: unknown): unknown {
  return (Object(unwrapQueryError(err)) as { readonly code?: unknown }).code
}

function chunks<T>(rows: readonly T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) out.push(rows.slice(i, i + INSERT_CHUNK))
  return out
}

/** The adopted rows of each new series, so one UPDATE sets one series id (#756). */
function adoptedBySeries(adoptions: readonly Adoption[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const { eventId, seriesId } of adoptions) {
    const ids = out.get(seriesId)
    if (ids) ids.push(eventId)
    else out.set(seriesId, [eventId])
  }
  return out
}

/** The calendar's own row, scoped to its owner. */
function ownCalendar(userId: string, calendarId: string): SQL {
  return and(
    eq(googleImportCalendars.userId, userId),
    eq(googleImportCalendars.calendarId, calendarId),
  )!
}

/** Every link of the calendar, scoped to its owner. */
function ownLinks(userId: string, calendarId: string): SQL {
  return and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.calendarId, calendarId))!
}

/** One person's calendar list at a provider (Google's by default), read for the colour backfill (#674). */
export type CalendarListReader = (
  provider?: CalendarProvider,
) => Promise<readonly GoogleCalendarListEntry[]>

/**
 * A reader of `userId`'s calendar lists that reads each provider's at most once
 * (#681 m2): a round of syncs shares one, so its uncoloured calendars cost one
 * read between them, and a round whose calendars all have their colour reads
 * none. A failed read is shared by that provider's calendars alone; the next
 * round reads again.
 */
export function calendarListOnce(userId: string): CalendarListReader {
  const listed = new Map<CalendarProvider, Promise<readonly GoogleCalendarListEntry[]>>()
  return (provider = 'google') => {
    const reading = listed.get(provider) ?? readerFor(userId, provider).listCalendars()
    listed.set(provider, reading)
    return reading
  }
}

/**
 * The calendar's colour from calendarList (#674), for a row stored with none: a
 * one-off backfill for calendars picked before the column existed, so a run
 * on a calendar that has its colour never reads calendarList. Best effort: a
 * failure is logged by its class name (never the calendar id) and the run goes
 * on without a colour, to try again next run.
 */
async function backfillColor(
  userId: string,
  calendarId: string,
  readCalendarList: CalendarListReader,
): Promise<string | null> {
  try {
    const listed = await readCalendarList(providerOf(calendarId))
    return googleCalendarColor(listed.find((entry) => entry.id === calendarId)?.backgroundColor)
  } catch (err) {
    logger.warn(
      { userId, errorName: failureName(err), ...importErrorFields(err) },
      'Google calendar colour backfill failed',
    )
    return null
  }
}

/**
 * Lists the calendar's changes since its token. A 410 Gone runs exactly one
 * full list (`syncToken: null`); the read client rethrows a 410 on a full list,
 * so this can never loop. `fullList`: the items are the whole calendar, not changes.
 */
async function listChanges(
  reader: CalendarReader,
  calendarId: string,
  syncToken: string | null,
  now: Date,
): Promise<{
  readonly items: readonly GoogleEvent[]
  readonly nextSyncToken: string | null
  readonly fullList: boolean
}> {
  const first = await at('list', () => reader.listEvents({ calendarId, syncToken, now }))
  if (first.kind === 'events') {
    return { items: first.events, nextSyncToken: first.nextSyncToken, fullList: syncToken === null }
  }
  // A full list is never `syncTokenExpired`: the read client rethrows its 410.
  const full = (await at('resync', () =>
    reader.listEvents({ calendarId, syncToken: null, now }),
  )) as CalendarEvents
  return { items: full.events, nextSyncToken: full.nextSyncToken, fullList: true }
}

/** The items a full-read provider's list left out, as it answers for each now; else none. */
async function confirmAbsent(
  reader: CalendarReader,
  calendarId: string,
  items: readonly GoogleEvent[],
  state: Pick<SyncState, 'links' | 'events' | 'series'>,
  now: Date,
): Promise<readonly GoogleEvent[]> {
  if (!reader.confirmAbsent) return []
  const held = absentLinks(items, state, now).map(({ googleEventId, etag }) => ({
    id: googleEventId,
    etag,
  }))
  if (held.length === 0) return []
  return at('list', () => reader.confirmAbsent!({ calendarId, now, held }))
}

/** The stored state without the links in `ids`. */
function withoutLinks<T extends Pick<SyncState, 'links'>>(state: T, ids: ReadonlySet<string>): T {
  return { ...state, links: new Map([...state.links].filter(([id]) => !ids.has(id))) }
}

/**
 * The occurrences the plan puts back in their place, each from its series'
 * rule, never looser than the row it replaces and held to the `sharing` chosen
 * for it.
 */
function refillRows(
  plan: SyncPlan,
  sharing: ReadonlyMap<string, SeriesSharing>,
): GenerationPlan['rows'] {
  return plan.refills.flatMap(({ series, starts, floor }) => {
    const rows = occurrenceAt(series, starts).map((row) => (floor ? withinFloor(row, floor) : row))
    return applyChoices({ rule: series, choices: sharing.get(series.id)?.choices ?? [], rows }).rows
  })
}

/**
 * The first sync's candidates: the person's unlinked events at a listed
 * one-off's start, or at a fallback master's instance's (#415): one the run
 * expanded, or a listed exception of an expanded master.
 */
async function readMatches(
  userId: string,
  items: readonly GoogleEvent[],
  expansions: readonly FetchedExpansion[],
  timeZone: string,
): Promise<Map<string, string>> {
  const expanded = new Set(expansions.map((expansion) => expansion.masterId))
  const candidates = [
    ...items.filter((item) =>
      item.recurringEventId
        ? expanded.has(item.recurringEventId)
        : (item.recurrence?.length ?? 0) === 0,
    ),
    ...expansions.flatMap((expansion) => expansion.instances),
  ]
  const starts = new Set<number>()
  for (const item of candidates) {
    const fields = eventFields(item, timeZone)
    if (fields?.startAt) starts.add(fields.startAt.getTime())
  }
  if (starts.size === 0) return new Map()
  const rows = await db
    .select({ id: events.id, title: events.title, startAt: events.startAt })
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        inArray(
          events.startAt,
          [...starts].map((ms) => new Date(ms)),
        ),
        // Any calendar's link: an event imported from another calendar is not
        // the person's own. A copy of that same Google item never gets here
        // (`withoutCopies`), so this only keeps a different Google item at the
        // same title and start from matching it.
        notLinked(),
      ),
    )
  return new Map(rows.map((row) => [matchKey(row.title, row.startAt!), row.id]))
}

/**
 * The first sync's series candidates (#415): the person's series no link of
 * any calendar names, first starting where a listed master the mapper repeats
 * does, by `seriesMatchKey` (the plan compares title and rule). A series with
 * extra times (cybond-specs#58) is one candidate per time (`seriesTimes`), so
 * it is read when it first starts near enough for one of them to.
 */
async function readSeriesMatches(
  userId: string,
  items: readonly GoogleEvent[],
  timeZone: string,
): Promise<Map<string, string>> {
  const starts = new Set<number>()
  for (const item of items) {
    if (item.recurringEventId || (item.recurrence?.length ?? 0) === 0) continue
    const mapping = mapGoogleRecurrence(item, timeZone)
    if (mapping.kind === 'series') starts.add(mapping.series.startsAt.getTime())
  }
  if (starts.size === 0) return new Map()
  const first = Math.min(...starts)
  const last = Math.max(...starts)
  const rows = await db
    .select({
      id: eventSeries.id,
      title: eventSeries.title,
      startsAt: eventSeries.startsAt,
      freq: eventSeries.freq,
      weekdays: eventSeries.weekdays,
      dayOfMonth: eventSeries.dayOfMonth,
      nthOrdinal: eventSeries.nthOrdinal,
      nthWeekday: eventSeries.nthWeekday,
      month: eventSeries.month,
      timeZone: eventSeries.timeZone,
      until: eventSeries.until,
      slots: eventSeries.slots,
    })
    .from(eventSeries)
    .where(
      and(
        eq(eventSeries.userId, userId),
        or(
          inArray(
            eventSeries.startsAt,
            [...starts].map((ms) => new Date(ms)),
          ),
          and(
            ne(eventSeries.slots, []),
            between(
              eventSeries.startsAt,
              new Date(first - FIRST_TIME_WALK_MS),
              // Later in its first day than the time a master repeats.
              new Date(last + MS_PER_DAY),
            ),
          ),
        ),
        // A series a link names is an import's, never the person's own.
        notExists(
          db
            .select({ id: googleEventLinks.id })
            .from(googleEventLinks)
            .where(
              and(
                eq(googleEventLinks.userId, eventSeries.userId),
                eq(googleEventLinks.seriesId, eventSeries.id),
              ),
            ),
        ),
      ),
    )
  return new Map(
    rows.flatMap(({ id, ...row }) =>
      seriesTimes(row).map((time) => [seriesMatchKey(time), id] as const),
    ),
  )
}

/**
 * The listed Google ids (and their masters' ids) that another of the person's
 * calendars owns (`OWNING_STATES`, not released). Google gives an event the same
 * id in every calendar it sits in, so this is how a second calendar finds its
 * copy. A detached link there (a deselect, a "keep" disconnect, or a kept fixed,
 * past or completed row) still owns the item, so its kept row is never imported
 * twice, and so does an unreleased suppressed one (a Cybond delete sticks); only
 * a released one (Google's delete, as in a move) lets it in. Read in chunks of
 * `INSERT_CHUNK` ids.
 */
async function readCopies(
  userId: string,
  calendarId: string,
  items: readonly GoogleEvent[],
): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const item of items) {
    for (const id of [item.id, item.recurringEventId]) if (id != null) ids.add(id)
  }
  const copies = new Set<string>()
  for (const chunk of chunks([...ids])) {
    const rows = await db
      .select({ googleEventId: googleEventLinks.googleEventId })
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, userId),
          ne(googleEventLinks.calendarId, calendarId),
          inArray(googleEventLinks.state, OWNING_STATES),
          isNull(googleEventLinks.releasedAt),
          inArray(googleEventLinks.googleEventId, chunk),
        ),
      )
    for (const row of rows) copies.add(row.googleEventId)
  }
  return copies
}

/**
 * The uid keys (`uidKeyOf`) of the listed items' iCalUIDs that another of the
 * person's calendars owns as `readCopies` reads it (#377 "import once"): the
 * same meeting under another Google id, as in a calendar it was shared into.
 * The first calendar to import a meeting owns it. Read in chunks of
 * `INSERT_CHUNK` iCalUIDs, which are never logged.
 */
async function readUidOwners(
  userId: string,
  calendarId: string,
  items: readonly GoogleEvent[],
): Promise<Set<string>> {
  const uids = new Set<string>()
  for (const item of items) if (item.iCalUID) uids.add(item.iCalUID)
  const owned = new Set<string>()
  for (const chunk of chunks([...uids])) {
    const rows = await db
      .select({
        icalUid: googleEventLinks.icalUid,
        recurringEventId: googleEventLinks.recurringEventId,
        originalStartAt: googleEventLinks.originalStartAt,
      })
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, userId),
          ne(googleEventLinks.calendarId, calendarId),
          inArray(googleEventLinks.state, OWNING_STATES),
          isNull(googleEventLinks.releasedAt),
          inArray(googleEventLinks.icalUid, chunk),
        ),
      )
    for (const row of rows) {
      const key = uidKeyOf(row)
      if (key !== null) owned.add(key)
    }
  }
  return owned
}

/** A listed recurring master: the items a run generates a series for. */
function isListedMaster(item: GoogleEvent): boolean {
  return (item.recurrence?.length ?? 0) > 0
}

/** What a released series of a listed master's meeting kept (`readReleasedKept`, #735). */
interface ReleasedKept {
  /** The instants its kept rows and its kept overrides' original slots fill, by iCalUID. */
  readonly starts: Map<string, Set<number>>
  /** The starts of the timed fixed rows among them, by iCalUID: each holds its day (#898). */
  readonly fixed: Map<string, Set<number>>
  /** The spans of the all-day fixed ones (`allDaySpan`), by iCalUID (#898). */
  readonly spans: Map<string, KeptSpan[]>
  /** The uid keys (`uidKeyOf`) of its kept override links. */
  readonly overrides: Set<string>
}

/**
 * What a series Google's delete released (#377) still keeps for the listed
 * masters' meetings (#735), in any of the person's calendars but never a
 * deselect's (`DESELECTED_ETAG`: that series moves on whole, `withDonors`): its
 * upcoming rows the end kept (an all-day one under way too), of any status (fixed or completed, or checked
 * in, which the end made one-offs whose check-ins still name the series), and
 * its master's override links that still own (`OWNING_STATES`, unreleased: a
 * fixed, past or completed row, or a Cybond delete). A series of the meeting
 * the run generates or rebuilds leaves their instants and the overrides'
 * original slots (`releasedKept`), and a fixed row's whole day (`releasedFixed`,
 * #898: the person may have moved it off its slot) or, all-day, its span
 * (`releasedSpans`), and a listed child at a kept override's slot
 * is skipped (`withoutCopies`), so each kept row stays the one at its slot.
 * Owner-scoped; read in chunks of `INSERT_CHUNK` iCalUIDs and ids, which are
 * never logged.
 */
async function readReleasedKept(
  userId: string,
  items: readonly GoogleEvent[],
  now: Date,
): Promise<ReleasedKept> {
  const kept: ReleasedKept = {
    starts: new Map(),
    fixed: new Map(),
    spans: new Map(),
    overrides: new Set(),
  }
  const hold = (uid: string, at: Date, into = kept.starts): void => {
    const starts = into.get(uid) ?? new Set<number>()
    starts.add(at.getTime())
    into.set(uid, starts)
  }
  const uids = new Set<string>()
  for (const item of items) if (isListedMaster(item) && item.iCalUID) uids.add(item.iCalUID)
  const released = []
  for (const chunk of chunks([...uids])) {
    released.push(
      ...(await db
        .select({
          calendarId: googleEventLinks.calendarId,
          googleEventId: googleEventLinks.googleEventId,
          seriesId: googleEventLinks.seriesId,
          icalUid: googleEventLinks.icalUid,
        })
        .from(googleEventLinks)
        .where(
          and(
            eq(googleEventLinks.userId, userId),
            eq(googleEventLinks.kind, 'series'),
            isNotNull(googleEventLinks.releasedAt),
            ne(googleEventLinks.etag, DESELECTED_ETAG),
            inArray(googleEventLinks.icalUid, chunk),
          ),
        )),
    )
  }
  // The read's `in` names an iCalUID: every released link carries one.
  const seriesUids = new Map<string, string>()
  for (const link of released)
    if (link.seriesId !== null) seriesUids.set(link.seriesId, link.icalUid!)
  for (const chunk of chunks([...seriesUids.keys()])) {
    const rows = await db
      .select({
        seriesId: events.seriesId,
        checkInSeriesId: checkIns.seriesId,
        startAt: events.startAt,
        fixed: events.fixed,
        endAt: events.endAt,
        allDay: events.allDay,
      })
      .from(events)
      .leftJoin(checkIns, and(eq(checkIns.eventId, events.id), eq(checkIns.userId, events.userId)))
      .where(
        and(
          eq(events.userId, userId),
          startsOrLastsPast(now),
          or(inArray(events.seriesId, chunk), inArray(checkIns.seriesId, chunk)),
        ),
      )
    for (const row of rows) {
      // A row in another series now is that series'; the `or` names one of the two ids.
      const uid = seriesUids.get((row.seriesId ?? row.checkInSeriesId)!)
      if (uid === undefined) continue
      hold(uid, row.startAt!)
      if (!row.fixed) continue
      const span = allDaySpan(row)
      if (span === null) hold(uid, row.startAt!, kept.fixed)
      else kept.spans.set(uid, [...(kept.spans.get(uid) ?? []), span])
    }
  }
  const masters = new Set(released.map((link) => `${link.calendarId}\u0000${link.googleEventId}`))
  for (const chunk of chunks([...new Set(released.map((link) => link.icalUid!))])) {
    const rows = await db
      .select({
        icalUid: googleEventLinks.icalUid,
        calendarId: googleEventLinks.calendarId,
        recurringEventId: googleEventLinks.recurringEventId,
        originalStartAt: googleEventLinks.originalStartAt,
      })
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, userId),
          eq(googleEventLinks.kind, 'override'),
          inArray(googleEventLinks.state, OWNING_STATES),
          isNull(googleEventLinks.releasedAt),
          inArray(googleEventLinks.icalUid, chunk),
        ),
      )
    for (const row of rows) {
      if (!masters.has(`${row.calendarId}\u0000${row.recurringEventId}`)) continue
      const key = uidKeyOf(row)
      if (key === null) continue
      kept.overrides.add(key)
      hold(row.icalUid!, row.originalStartAt!)
    }
  }
  return kept
}

/** A place in the released links, in `(released_at, id)` order (#377 adoption). */
interface AdoptCursor {
  readonly releasedAt: Date
  readonly linkId: string
}

/** A released link of another calendar, as the adoption read returns it. */
interface ReleasedLink {
  readonly id: string
  /** Null for a link released before its iCalUID was backfilled (#740). */
  readonly icalUid: string | null
  readonly releasedAt: Date
  readonly googleEventId: string
}

/** The calendar's columns `adoptStart` reads. */
interface AdoptStartFields {
  readonly firstSyncedAt: Date
  readonly adoptCursorReleasedAt: Date | null
  readonly adoptCursorLinkId: string | null
}

/** The meetings a run looks up, and where the next run reads from (null: where this one did). */
interface Adoptable {
  readonly uids: readonly string[]
  /** The Google ids of released links with no iCalUID, read one by one (#740). */
  readonly ids: readonly string[]
  readonly cursor: AdoptCursor | null
}

/**
 * Where a calendar's adoption read starts: its stored cursor or, before it has
 * one, its first sync less `ADOPT_SETTLE_MS`. That first sync was a full list,
 * which held every copy whose release had landed, and every release stamped
 * before that start had landed by then (`ADOPT_SETTLE_MS` says why).
 */
function adoptStart(claimed: AdoptStartFields): AdoptCursor {
  return claimed.adoptCursorReleasedAt === null
    ? {
        releasedAt: new Date(claimed.firstSyncedAt.getTime() - ADOPT_SETTLE_MS),
        linkId: NIL_UUID,
      }
    : // The batch writes the two columns together.
      { releasedAt: claimed.adoptCursorReleasedAt, linkId: claimed.adoptCursorLinkId! }
}

/** The later of two places in `(released_at, id)` order, `b` on a tie. */
function laterCursor(a: AdoptCursor, b: AdoptCursor): AdoptCursor {
  const apart = a.releasedAt.getTime() - b.releasedAt.getTime()
  // Postgres orders uuids as their hex text, as these lowercase strings compare.
  return apart > 0 || (apart === 0 && a.linkId > b.linkId) ? a : b
}

/**
 * Where a full list leaves the cursor (#745): it holds every copy this calendar
 * has, and every release stamped by `now - ADOPT_SETTLE_MS` had landed before
 * its run read, so it passes them all, and the page its run read too; never
 * behind `start`, where the run read from. Null: the cursor stays.
 */
function fullListCursor(
  start: AdoptCursor,
  page: AdoptCursor | null,
  now: Date,
): AdoptCursor | null {
  const settled = { releasedAt: new Date(now.getTime() - ADOPT_SETTLE_MS), linkId: NIL_UUID }
  const raised = laterCursor(laterCursor(page ?? settled, settled), start)
  return raised === start ? null : raised
}

/**
 * The links another of the person's calendars released (Google's delete there,
 * as in a move) past `start` in `(released_at, id)` order (#377 adoption): one-offs
 * and masters only, since an instance's meeting is its master's, and only those
 * no unreleased owning link of the person holds anywhere, so a Cybond delete
 * still sticks and a meeting another calendar already took is never looked up.
 * The compound keyset pages through links released at one instant (one run
 * releases many at its `now`) without skipping or repeating one. Rows are links,
 * not meetings: `adoptionPage` dedupes the iCalUIDs and picks the next cursor.
 * A link released before its iCalUID was backfilled (#740) is read too, and is
 * held by an owner with its Google id, since that is all it can be looked up by.
 */
async function readAdoptable(
  userId: string,
  calendarId: string,
  start: AdoptCursor,
): Promise<ReleasedLink[]> {
  const owner = alias(googleEventLinks, 'owner')
  const rows = await db
    .select({
      id: googleEventLinks.id,
      icalUid: googleEventLinks.icalUid,
      releasedAt: googleEventLinks.releasedAt,
      googleEventId: googleEventLinks.googleEventId,
    })
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        ne(googleEventLinks.calendarId, calendarId),
        // A null `released_at` compares as null, so only released links pass.
        sql`(${googleEventLinks.releasedAt}, ${googleEventLinks.id}) > (${start.releasedAt.toISOString()}::timestamptz, ${start.linkId}::uuid)`,
        isNull(googleEventLinks.recurringEventId),
        notExists(
          db
            .select({ one: sql`1` })
            .from(owner)
            .where(
              and(
                eq(owner.userId, googleEventLinks.userId),
                or(
                  eq(owner.icalUid, googleEventLinks.icalUid),
                  and(
                    isNull(googleEventLinks.icalUid),
                    eq(owner.googleEventId, googleEventLinks.googleEventId),
                  ),
                ),
                isNull(owner.recurringEventId),
                inArray(owner.state, OWNING_STATES),
                isNull(owner.releasedAt),
              ),
            ),
        ),
      ),
    )
    .orderBy(googleEventLinks.releasedAt, googleEventLinks.id)
    .limit(ADOPT_ROWS_PER_READ)
  // The WHERE holds `released_at` non-null.
  return rows.map((row) => ({ ...row, releasedAt: row.releasedAt! }))
}

/**
 * One read of the released links, in order: its distinct iCalUIDs (a later link
 * of a meeting already taken is consumed with it) and the distinct Google ids of
 * those with none (#740), looked up one by one unless together
 * they reach `MAX_ADOPTIONS_PER_RUN`, when the run lists in full instead. Either
 * way every row is consumed, and the cursor passes only those released at or
 * before `settled` (`now - ADOPT_SETTLE_MS`): a newer one is looked up now but
 * stays ahead of the cursor, so a release its run commits later, stamped
 * earlier, still lands ahead of it and is read next time. A lookup that finds
 * nothing is passed like any other, so an absent meeting is never read again
 * once settled. Null: nothing settled was read, and the cursor stays.
 */
function adoptionPage(rows: readonly ReleasedLink[], settled: number): Adoptable {
  let cursor: AdoptCursor | null = null
  for (const row of rows) {
    if (row.releasedAt.getTime() <= settled) cursor = { releasedAt: row.releasedAt, linkId: row.id }
  }
  const uids = new Set<string>()
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.icalUid === null) ids.add(row.googleEventId)
    else uids.add(row.icalUid)
  }
  return { uids: [...uids], ids: [...ids], cursor }
}

/** The listed items, then each looked-up item whose Google id none before it has. */
function withAdopted(
  listed: readonly GoogleEvent[],
  adopted: readonly GoogleEvent[],
): GoogleEvent[] {
  const seen = new Set(listed.map((item) => item.id))
  const out = [...listed]
  for (const item of adopted) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

/**
 * What a failed adoption lookup does to the run (#744): `fail` rethrows (no
 * status, such as a network error or a revoked grant; 401, 403, 429; anything
 * below 4xx), `skip` drops that uid (any other 4xx: Google refusing that one
 * uid), `outage` is retried once and then dropped only when another lookup of
 * the page answered (5xx).
 */
function lookupFailure(err: unknown): 'fail' | 'skip' | 'outage' {
  const { httpStatus } = importErrorFields(err)
  if (
    httpStatus === undefined ||
    httpStatus < HTTP_CLIENT_ERROR ||
    RUN_FAILING_STATUSES.has(httpStatus)
  ) {
    return 'fail'
  }
  return httpStatus >= HTTP_SERVER_ERROR ? 'outage' : 'skip'
}

/** The adoptable meetings' items found in this calendar, and how many lookups were skipped. */
interface AdoptedLookups {
  readonly items: readonly GoogleEvent[]
  /** The uids Google answered for, each listed whole. */
  readonly found: readonly string[]
  readonly skipped: number
}

/** A 5xx lookup is tried this many times in a run before it may be skipped (#744). */
const OUTAGE_ATTEMPTS = 2

/** One adoption lookup (by iCalUID or by Google id), once it no longer throws. */
type Lookup<T> =
  | { readonly kind: 'found'; readonly value: T }
  | { readonly kind: 'skip' }
  | { readonly kind: 'outage'; readonly error: unknown }

/**
 * One lookup: Google's answer, `skip` for a 4xx Google gives that uid or id
 * alone, or the last 5xx once `OUTAGE_ATTEMPTS` all failed with one. A `fail`
 * rethrows.
 */
async function lookUp<T>(read: () => Promise<T>): Promise<Lookup<T>> {
  let error: unknown
  for (let attempt = 0; attempt < OUTAGE_ATTEMPTS; attempt += 1) {
    try {
      return { kind: 'found', value: await read() }
    } catch (err) {
      const failure = lookupFailure(err)
      if (failure === 'fail') throw err
      if (failure === 'skip') return { kind: 'skip' }
      error = err
    }
  }
  return { kind: 'outage', error }
}

/**
 * Each adoptable meeting looked up in this calendar by iCalUID, one Google list
 * each, with the count of lookups skipped. A released link with no iCalUID
 * (#740) is read by its Google id first (Google gives an event the same id in
 * every calendar it sits in): an item that has an iCalUID now has its meeting
 * listed whole by it, one with none still is taken as it is, and an absent or
 * cancelled one adds nothing. A uid or id Google refuses on its own (a
 * 4xx other than auth or rate limits, or a 5xx on every attempt while another
 * lookup of the page answered) contributes no items and the cursor still passes
 * it, so one bad uid never stops the calendar's sync for good. If no lookup
 * answered, the first 5xx is rethrown: an outage must not skip a whole page.
 * Nothing of a uid or id is logged.
 */
async function lookUpAdoptable(
  reader: CalendarReader,
  calendarId: string,
  adoptable: Pick<Adoptable, 'uids' | 'ids'>,
): Promise<AdoptedLookups> {
  const items: GoogleEvent[] = []
  const found: string[] = []
  const outages: unknown[] = []
  let skipped = 0
  let answered = false
  const answer = <T>(looked: Lookup<T>): T | undefined => {
    if (looked.kind === 'found') {
      answered = true
      return looked.value
    }
    if (looked.kind === 'outage') outages.push(looked.error)
    skipped += 1
    return undefined
  }
  const uids = [...adoptable.uids]
  for (const eventId of adoptable.ids) {
    const item = answer(await lookUp(() => reader.getEvent({ calendarId, eventId })))
    if (!item || item.status === 'cancelled') continue
    if (!item.iCalUID) items.push(item)
    else if (!uids.includes(item.iCalUID)) uids.push(item.iCalUID)
  }
  for (const iCalUID of uids) {
    const meeting = answer(await lookUp(() => reader.listEventsByUid({ calendarId, iCalUID })))
    if (meeting === undefined) continue
    items.push(...meeting)
    found.push(iCalUID)
  }
  if (!answered && outages.length > 0) throw outages[0]
  return { items, found, skipped }
}

/**
 * One import per Google item per person: an item another calendar owns
 * (`OWNING_STATES`, unreleased: `readCopies`) is skipped here (never imported
 * twice), as is an instance whose master is. So is the same meeting under
 * another Google id (#377): an item whose uid key another calendar owns, its
 * iCalUID for a one-off or master, its iCalUID and original start for an
 * instance, so other instances of the meeting still come in. An item this
 * calendar links itself keeps syncing, so a copy imported before this rule is
 * never orphaned. The first calendar to import an item owns it until Google's
 * delete there releases its link; a Cybond delete (unreleased) owns it for good.
 * A child at a slot a released series' kept override holds (`keptOverrides`,
 * `readReleasedKept`, #735) is skipped too, whichever master takes it.
 */
function withoutCopies(
  items: readonly GoogleEvent[],
  links: ReadonlyMap<string, LinkRow>,
  copies: ReadonlySet<string>,
  owned: ReadonlySet<string>,
  keptOverrides: ReadonlySet<string>,
  timeZone: string,
): GoogleEvent[] {
  const elsewhere = (id: string | null | undefined): boolean =>
    id != null && copies.has(id) && !links.has(id)
  const heldIn = (keys: ReadonlySet<string>, item: GoogleEvent): boolean => {
    const key = uidKey(item, timeZone)
    return key !== null && keys.has(key) && !links.has(item.id ?? '')
  }
  const heldElsewhere = (item: GoogleEvent): boolean => heldIn(owned, item)
  const copy = (item: GoogleEvent): boolean => [item.id, item.recurringEventId].some(elsewhere)
  // An instance follows its master (review Major 1): one this calendar links
  // live or imports in this run takes every override of it, even one whose
  // (iCalUID, original start) another calendar's copy of the series holds, so
  // no copy keeps a stale occurrence. Those duplicate series are the collapse's.
  const keptMasters = new Set(
    items
      .filter((item) => !item.recurringEventId && !copy(item) && !heldElsewhere(item))
      .map((item) => item.id),
  )
  const ownMaster = (id: string | null | undefined): boolean =>
    id != null && (links.get(id)?.state === 'active' || keptMasters.has(id))
  // A released series' kept override (#735) stays the one row at its slot,
  // under whichever master takes the meeting now: no copy of it lands beside it.
  return items.filter(
    (item) =>
      !copy(item) &&
      !heldIn(keptOverrides, item) &&
      !(heldElsewhere(item) && !ownMaster(item.recurringEventId)),
  )
}

/** A Cybond event as the plan reads it (`TargetEvent`). */
const eventColumns = {
  id: events.id,
  seriesId: events.seriesId,
  startAt: events.startAt,
  endAt: events.endAt,
  allDay: events.allDay,
  status: events.status,
  fixed: events.fixed,
}

/**
 * A linked series' occurrence as the plan reads it: `checkedIn`, the row a
 * rebuild's series clear keeps (#771, as `noCheckIn()` spares it), the time of
 * the day it is (cybond-specs#58), and the row's own sharing, the floor of the
 * row the rebuild writes for that time of its day (`SharingFloor`).
 */
const occurrenceColumns = {
  ...eventColumns,
  checkedIn: hasCheckIn(),
  seriesSlot: events.seriesSlot,
  visibility: events.visibility,
  locationVisible: events.locationVisible,
  descriptionVisible: events.descriptionVisible,
  details: events.details,
}

/**
 * The rows at each listed override's slot on its linked series (#420), of any
 * status and age: at every instant `applyChild` may find the occurrence at
 * (`seriesOccurrenceStarts`, which holds `movedSeriesStarts`). Only for a child
 * the plan may look a slot up for (`needsSlot`), under a stored `active` series
 * master link. The occurrence read
 * sees no row older than FIRST_SYNC_PAST_DAYS (it lists a completed one since
 * #880), so without this the plan would take such a slot as free and create the override
 * beside its row; seen, the row holds the slot as a past pending one does, and
 * the override's link is suppressed. A cancellation reads its slot too (#587):
 * a held row there is the occurrence, so the pending row at a later candidate,
 * or beside it, stays, whichever other children the run lists. Read per series,
 * in chunks of `INSERT_CHUNK` starts.
 */
async function readSlotRows(
  userId: string,
  items: readonly GoogleEvent[],
  stored: Pick<SyncState, 'links' | 'series'>,
  timeZone: string,
): Promise<TargetEvent[]> {
  const starts = new Map<string, Set<number>>()
  for (const item of items) {
    // An item with no id never reaches the plan (`normalise`).
    if (!item.id || !item.recurringEventId || !needsSlot(item, stored.links.get(item.id))) continue
    const master = stored.links.get(item.recurringEventId)
    const series =
      master?.kind === 'series' && master.state === 'active' && master.seriesId !== null
        ? stored.series.get(master.seriesId)
        : undefined
    const original = instantOf(item.originalStartTime, timeZone)
    if (!series || !original) continue
    const own = starts.get(series.id) ?? new Set<number>()
    for (const start of seriesOccurrenceStarts(series, original)) own.add(start.getTime())
    starts.set(series.id, own)
  }
  const rows: TargetEvent[] = []
  for (const [seriesId, own] of starts) {
    for (const chunk of chunks([...own])) {
      const found = await db
        // `checkedIn`: a checked-in row holds its slot like a completed one (#813).
        .select({ ...eventColumns, checkedIn: hasCheckIn() })
        .from(events)
        .where(
          and(
            eq(events.userId, userId),
            eq(events.seriesId, seriesId),
            inArray(
              events.startAt,
              chunk.map((ms) => new Date(ms)),
            ),
          ),
        )
      rows.push(...(found as TargetEvent[]))
    }
  }
  return rows
}

/** The donors `readDonors` found, with the rows they point at. */
interface DonorRead {
  readonly donors: DonorLink[]
  readonly events: TargetEvent[]
  readonly series: (typeof eventSeries.$inferSelect)[]
}

/**
 * The links a deselect released in the person's other calendars (#377 move):
 * `detached`, stamped, with `DESELECTED_ETAG`, for the listed items' iCalUIDs,
 * with their targets, their series and those series' occurrences (any status), as
 * `readState` reads this calendar's: a target carries `editedSinceSync` (#901),
 * since a deselect leaves the link's stamp as the sync last wrote it (a legacy
 * release reads as edited: `readTargets`). The plan takes one per item
 * (`withDonors`) and the batch moves it here. Owner-scoped; read in chunks of `INSERT_CHUNK`
 * iCalUIDs and ids, which are never logged.
 */
async function readDonors(
  userId: string,
  calendarId: string,
  items: readonly GoogleEvent[],
  now: Date,
): Promise<DonorRead> {
  const donors = await readDonorLinks(userId, calendarId, items)
  const targetIds = donors.flatMap((donor) => (donor.eventId === null ? [] : [donor.id]))
  const seriesIds = donors.flatMap((donor) =>
    donor.kind === 'series' && donor.seriesId !== null ? [donor.seriesId] : [],
  )
  const read: DonorRead = { donors, events: [], series: [] }
  for (const chunk of chunks(seriesIds)) {
    read.series.push(
      ...(await db
        .select()
        .from(eventSeries)
        .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, chunk)))),
    )
    const rows = await db
      .select(occurrenceColumns)
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          inArray(events.seriesId, chunk),
          gte(events.startAt, new Date(now.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY)),
        ),
      )
    read.events.push(...(rows as TargetEvent[]))
  }
  // Targets last, so a target that is also an occurrence keeps its mark (#901).
  for (const chunk of chunks(targetIds)) {
    read.events.push(
      ...(await readTargets(
        and(eq(googleEventLinks.userId, userId), inArray(googleEventLinks.id, chunk))!,
        true,
      )),
    )
  }
  return read
}

/** The donor links alone (`readDonors`): owner-scoped, in chunks of iCalUIDs never logged. */
async function readDonorLinks(
  userId: string,
  calendarId: string,
  items: readonly GoogleEvent[],
): Promise<DonorLink[]> {
  const uids = new Set<string>()
  for (const item of items) if (item.iCalUID) uids.add(item.iCalUID)
  const donors: DonorLink[] = []
  for (const chunk of chunks([...uids])) {
    const rows = await db
      .select({
        id: googleEventLinks.id,
        calendarId: googleEventLinks.calendarId,
        createdAt: googleEventLinks.createdAt,
        googleEventId: googleEventLinks.googleEventId,
        kind: googleEventLinks.kind,
        state: googleEventLinks.state,
        eventId: googleEventLinks.eventId,
        seriesId: googleEventLinks.seriesId,
        recurringEventId: googleEventLinks.recurringEventId,
        originalStartAt: googleEventLinks.originalStartAt,
        etag: googleEventLinks.etag,
        exdates: googleEventLinks.exdates,
        expandedThrough: googleEventLinks.expandedThrough,
        icalUid: googleEventLinks.icalUid,
      })
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, userId),
          ne(googleEventLinks.calendarId, calendarId),
          eq(googleEventLinks.state, 'detached'),
          eq(googleEventLinks.etag, DESELECTED_ETAG),
          isNotNull(googleEventLinks.releasedAt),
          inArray(googleEventLinks.icalUid, chunk),
        ),
      )
    donors.push(...rows)
  }
  return withCalendarZones(userId, donors)
}

/**
 * The donors with their calendars' zones (#751), read only for a child with an
 * original start: an all-day one's stored instant is that day's midnight in its
 * own calendar's zone, which the match in `withDonors` needs. Owner-scoped.
 */
async function withCalendarZones(
  userId: string,
  donors: readonly DonorLink[],
): Promise<DonorLink[]> {
  const from = new Set(
    donors.flatMap((d) => (d.recurringEventId !== null && d.originalStartAt ? [d.calendarId] : [])),
  )
  if (from.size === 0) return [...donors]
  const rows = await db
    .select({
      calendarId: googleImportCalendars.calendarId,
      timeZone: googleImportCalendars.timeZone,
    })
    .from(googleImportCalendars)
    .where(
      and(
        eq(googleImportCalendars.userId, userId),
        inArray(googleImportCalendars.calendarId, [...from]),
      ),
    )
  const zones = new Map(rows.map((row) => [row.calendarId, row.timeZone]))
  return donors.map((d) =>
    zones.get(d.calendarId) ? { ...d, calendarTimeZone: zones.get(d.calendarId) } : d,
  )
}

/**
 * Whether a delta must be listed again in full (`needsAdoptionList`), read over
 * this calendar's links and the donor links its masters would take (#377
 * move): a fallback master moving in as a series adopts its rows from a full
 * list, as one of this calendar's does. It reads the items the run plans, its
 * copies left out (`withoutCopies`), so it never asks for a list whose plan
 * would adopt nothing and keep the token, asking again every run (#778). A
 * delta listing no master reads nothing.
 */
async function needsRelist(
  userId: string,
  calendarId: string,
  items: readonly GoogleEvent[],
  links: ReadonlyMap<string, LinkRow>,
  timeZone: string,
  now: Date,
): Promise<boolean> {
  if (!items.some(isListedMaster)) return false
  const copies = await readCopies(userId, calendarId, items)
  const owned = await readUidOwners(userId, calendarId, items)
  const released = await readReleasedKept(userId, items, now)
  const kept = withoutCopies(items, links, copies, owned, released.overrides, timeZone)
  const donors = await readDonorLinks(userId, calendarId, kept.filter(isListedMaster))
  const merged = withDonors(kept, [], links, donors, timeZone, listedWhole({ fullList: false }))
  return needsAdoptionList(kept, merged.links, timeZone, now)
}

/**
 * A linked row's text, null unless the plan compares it (`holdsFields`): an RDATE
 * occurrence's row, also under the etag a deselect gives its link (a donor's).
 */
function rdateText(
  column: typeof events.title | typeof events.description | typeof events.location,
) {
  const isRdate = and(
    eq(googleEventLinks.kind, 'override'),
    inArray(googleEventLinks.etag, [RDATE_ETAG, DESELECTED_ETAG]),
  )
  return sql<string | null>`case when ${isRdate} then ${column} end`
}

/**
 * The rows the links `where` picks point at, each marked `editedSinceSync`.
 * Every join is on id AND user_id: a link never surfaces another person's row.
 * Both stamps say whether the person changed the row after the sync last wrote
 * it (#733): the sync stamps the row and its link with the run's `now`, and a
 * deselect leaves the link's stamp alone, so a donor's row reads the same (#901).
 * `donors`: the links are a deselect's releases. A release now stamps only
 * `released_at`, after the sync's last write; one made before #901 set
 * `updated_at` with it, so `updated_at >= released_at` marks it and the row's
 * stamp no longer tells: it reads as edited and is kept, as the #900 stopgap
 * kept it. A run that leaves an edited row as it is while writing its link
 * keeps the mark for the next one (`beforeRowStamp`, #908).
 */
async function readTargets(where: SQL, donors = false): Promise<TargetEvent[]> {
  const targets = await db
    .select({
      ...eventColumns,
      // `checkedIn`: a linked row a check-in names is kept, not removed (#813).
      checkedIn: hasCheckIn(),
      eventUpdatedAt: events.updatedAt,
      linkUpdatedAt: googleEventLinks.updatedAt,
      linkReleasedAt: googleEventLinks.releasedAt,
      title: rdateText(events.title),
      description: rdateText(events.description),
      location: rdateText(events.location),
    })
    .from(googleEventLinks)
    .innerJoin(
      events,
      and(eq(events.id, googleEventLinks.eventId), eq(events.userId, googleEventLinks.userId)),
    )
    .where(where)
  return targets.map(({ eventUpdatedAt, linkUpdatedAt, linkReleasedAt, ...row }): TargetEvent => ({
    ...row,
    checkedIn: row.checkedIn === true,
    editedSinceSync:
      eventUpdatedAt.getTime() > linkUpdatedAt.getTime() ||
      (donors && linkReleasedAt !== null && linkUpdatedAt >= linkReleasedAt),
  }))
}

/** The calendar's links and every Cybond row the plan may touch. */
async function readState(userId: string, calendarId: string, now: Date) {
  const linkRows = await db
    .select({
      googleEventId: googleEventLinks.googleEventId,
      kind: googleEventLinks.kind,
      state: googleEventLinks.state,
      eventId: googleEventLinks.eventId,
      seriesId: googleEventLinks.seriesId,
      recurringEventId: googleEventLinks.recurringEventId,
      originalStartAt: googleEventLinks.originalStartAt,
      etag: googleEventLinks.etag,
      exdates: googleEventLinks.exdates,
      expandedThrough: googleEventLinks.expandedThrough,
      icalUid: googleEventLinks.icalUid,
      releasedAt: googleEventLinks.releasedAt,
    })
    .from(googleEventLinks)
    .where(ownLinks(userId, calendarId))
  const linked = await readTargets(ownLinks(userId, calendarId))
  const seriesRows = await db
    .select({ series: eventSeries })
    .from(googleEventLinks)
    .innerJoin(
      eventSeries,
      and(
        eq(eventSeries.id, googleEventLinks.seriesId),
        eq(eventSeries.userId, googleEventLinks.userId),
      ),
    )
    .where(and(ownLinks(userId, calendarId), eq(googleEventLinks.kind, 'series')))
  const seriesIds = seriesRows.map((row) => row.series.id)
  const occurrences =
    seriesIds.length === 0
      ? []
      : await db
          // Any status: the clear keeps a completed row too, so no RDATE lands beside it (#880).
          .select(occurrenceColumns)
          .from(events)
          .where(
            and(
              eq(events.userId, userId),
              inArray(events.seriesId, seriesIds),
              gte(events.startAt, new Date(now.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY)),
            ),
          )
  return {
    links: new Map<string, LinkRow>(linkRows.map((row) => [row.googleEventId, row])),
    // Targets last, so a target that is also an occurrence keeps its mark.
    events: new Map<string, TargetEvent>([
      ...occurrences.map((row) => [row.id, row as TargetEvent] as const),
      ...linked.map((row) => [row.id, row] as const),
    ]),
    occurrences: new Map(occurrences.map((row) => [row.id, row as TargetEvent])),
    series: new Map(seriesRows.map((row) => [row.series.id, row.series])),
  }
}

/** Each planned series' occurrences, read and planned by generation.ts, written by the batch. */
async function generate(plan: SyncPlan, now: Date): Promise<Map<string, GenerationPlan>> {
  const results = new Map<string, GenerationPlan>()
  for (const generation of plan.generations) {
    const result = await planSeriesGeneration(
      generation.series,
      now,
      generation.window,
      generationOptions(generation, now),
    )
    results.set(generation.series.id, result)
  }
  return results
}

/**
 * The sharing chosen for sessions of the series the plan rebuilds or puts an
 * occurrence back in (cybond-specs#64), by series: one read for them all, and one of their rows'
 * levels only when a series has a choice.
 */
async function readSharing(
  userId: string,
  plan: SyncPlan,
  stored: SyncState['series'],
  now: Date,
): Promise<ReadonlyMap<string, SeriesSharing>> {
  const refilled = new Map(plan.refills.map(({ series }) => [series.id, series]))
  const reached = [
    ...plan.generations.flatMap(({ rebuild, series }) => (rebuild ? [series] : [])),
    ...refilled.values(),
  ]
  const choicesRead = await sharingChoicesOf(userId, reached, now)
  const rowsRead = await storedSessionsOf(
    userId,
    reached.filter(({ id }) => choicesRead.has(id)),
    now,
  )
  return new Map(
    [...choicesRead].map(([id, choices]) => {
      // Non-null: both are always of a stored series.
      const series = stored.get(id)!
      const read = rowsRead.get(id) ?? []
      const held = [...mapChoices(series, choices, read).values()].flat()
      const places = new Set(held.map(({ startAt }) => startAt.getTime()))
      const chosen = read.filter(({ originalStartAt }) => places.has(originalStartAt.getTime()))
      return [
        id,
        {
          choices,
          rows: countedSessions(series, choices, read),
          chosen: new Set(chosen.map(({ eventId }) => eventId)),
        },
      ]
    }),
  )
}

/**
 * The instant the batch runs at, on the run's clock (#421): its `now` carried
 * on by the time since its claim (`lease` less its length, `leaseMs`), which the
 * database measures at write time (`now()` stands still for the batch, one
 * transaction). The batch lands up to a lease after `now`, so a row that
 * started in between has started by this instant and no guard rewrites or
 * deletes it. On the run's clock, as the plan's `changeable` rule is: the
 * database's clock only measures the wait, so one clock's offset cancels.
 */
function batchInstant(now: Date, lease: Date, leaseMs: number): SQL {
  const claimed = new Date(lease.getTime() - leaseMs)
  return sql`(${now.toISOString()}::timestamptz + (now() - ${claimed.toISOString()}::timestamptz))`
}

/** The rows the batch may still rewrite or delete: the plan's `changeable` rule at its instant. */
function changeableAt(now: Date, lease: Date, leaseMs: number) {
  return [
    eq(events.fixed, false),
    eq(events.status, 'pending'),
    gt(events.startAt, batchInstant(now, lease, leaseMs)),
  ] as const
}

/** The rows the plan deletes. A checked-in row stays (#813), whatever the plan names. */
function plannedDeletes(plan: SyncPlan) {
  return [inArray(events.id, plan.eventDeletes), noCheckIn()] as const
}

/**
 * The plan's event inserts, less the rebuilt rows whose reminder may already
 * have gone out: those are written over the stored row (`keepRemindedRows`).
 * A row the batch itself deletes or moves to another start is never such a row:
 * the plan fills the start it leaves. That is judged by the batch's own guards,
 * so a row they have come to spare since the plan's read (completed, fixed,
 * started, edited) is still looked up, and gets no second row beside it. An
 * update that keeps the start needs no rule: the plan holds that slot.
 */
async function splitReminded(
  userId: string,
  plan: SyncPlan,
  now: Date,
  lease: Date,
  leaseMs: number,
): Promise<RowSplit> {
  if (plan.seriesClears.length === 0) return { kept: [], inserts: plan.eventInserts }
  const movedIds = plan.eventUpdates.flatMap(({ id, fields }) => (fields.startAt ? [id] : []))
  const leaving = and(
    or(and(...plannedDeletes(plan)), inArray(events.id, movedIds)),
    ...changeableAt(now, lease, leaseMs),
    lte(events.updatedAt, now),
  )!
  const rebuilt = and(
    eq(events.userId, userId),
    inArray(events.seriesId, plan.seriesClears),
    not(leaving),
  )
  return keepRemindedRows(plan.eventInserts, rebuilt, now)
}

/**
 * The run's one batch, in order: the person's lock (`lockPerson`), then the
 * lease guard, in front of every write. The state UPDATE matches only while
 * this run still holds the lease, as a data-modifying CTE whose SELECT divides
 * by the rows it returned, so a lost lease raises `division_by_zero` and
 * nothing below applies (src/server/goal-writes.ts).
 */
function batchOf(
  userId: string,
  calendarId: string,
  lease: Date,
  now: Date,
  nextSyncToken: string | null,
  plan: SyncPlan,
  backgroundColor: string | null,
  /** The summary this run claimed: a run with no changes leaves its counts stored (#413). */
  previousSummary: GoogleImportSummary | null,
  marks: {
    /** The adoption cursor this run moved to, or null to leave the stored one. */
    readonly adoptCursor: AdoptCursor | null
    /** Whether this calendar's iCalUID backfill list has run, this run or before (#736). */
    readonly uidBackfilled: boolean
  },
  leaseMs: number,
  /** Each linked series as the run read it: a series update writes only over its rule (#401 m5). */
  readSeries: ReadonlyMap<string, SeriesRule & Pick<typeof eventSeries.$inferSelect, 'updatedAt'>>,
  /** The rebuilt rows written over the stored row at their start, so a reminder sent stays sent. */
  kept: readonly KeptRow[],
): [BatchItem<'pg'>, ...BatchItem<'pg'>[]] {
  const { adoptCursor } = marks
  const own = ownCalendar(userId, calendarId)
  // Upcoming at the batch's own instant, never at the run's `now` (#421): one
  // predicate for an event update and its link's detach, so the two never judge
  // a row apart (#419).
  const changeable = changeableAt(now, lease, leaseMs)
  const guard = db.$with('guard').as(
    db
      .update(googleImportCalendars)
      .set({
        syncToken: nextSyncToken,
        firstSyncedAt: sql`coalesce(${googleImportCalendars.firstSyncedAt}, ${now})`,
        lastSyncedAt: now,
        // The mapper that planned this run (#756): a later raise lists in full once.
        // The backfill's mark (#736) is carried forward, so it lists in full once too.
        // The last change, not the last run (#413): a run with none stores its
        // mapper version only; `lastSyncedAt` above still moves.
        lastSummary: {
          ...nextStoredSummary(previousSummary, plan.summary, now, MAPPER_VERSION),
          ...(marks.uidBackfilled ? { uidBackfilled: true } : {}),
        },
        lastError: null,
        lastErrorAt: null,
        // A backfilled colour lands only with the run that read it, under its lease,
        // and never over one a refresh stored after the claim (#681 m1).
        ...(backgroundColor === null
          ? {}
          : {
              backgroundColor: sql`coalesce(${googleImportCalendars.backgroundColor}, ${backgroundColor})`,
            }),
        ...(adoptCursor === null
          ? {}
          : {
              adoptCursorReleasedAt: adoptCursor.releasedAt,
              adoptCursorLinkId: adoptCursor.linkId,
            }),
        updatedAt: now,
      })
      // Still this run's lease, still live, and still selected: a deselect, a
      // disconnect or a "remove" that lands mid-run rolls the whole batch back,
      // and so does a run that outlived its lease, which bounds how late a
      // release it stamped can land (`ADOPT_SETTLE_MS`).
      .where(
        and(
          own,
          eq(googleImportCalendars.syncLockedUntil, lease),
          gt(googleImportCalendars.syncLockedUntil, sql`now()`),
          eq(googleImportCalendars.selected, true),
        ),
      )
      .returning({ userId: googleImportCalendars.userId }),
  )
  const writes: BatchItem<'pg'>[] = []
  // Each donor link moves here first (#377), one row at a time, and only while
  // it is still the deselect's release: a reselect, another calendar's move or
  // a removal since the read makes its `ln(count(*))` take the log of zero
  // (`LATER_GUARD_MISSED`), so the whole batch rolls back as a lost lease and
  // the next run reads again. ln(1) is 0, a value nothing reads.
  for (const move of plan.moves) {
    const moved = db.$with('moved').as(
      db
        .update(googleEventLinks)
        .set({
          calendarId,
          googleEventId: move.googleEventId,
          recurringEventId: move.recurringEventId,
          state: 'active',
          releasedAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(googleEventLinks.id, move.linkId),
            eq(googleEventLinks.userId, userId),
            eq(googleEventLinks.calendarId, move.fromCalendarId),
            eq(googleEventLinks.state, 'detached'),
            eq(googleEventLinks.etag, DESELECTED_ETAG),
            isNotNull(googleEventLinks.releasedAt),
          ),
        )
        .returning({ id: googleEventLinks.id }),
    )
    writes.push(
      db
        .with(moved)
        .select({ matched: sql<number>`ln(count(*))` })
        .from(moved),
    )
  }
  for (const rows of chunks(plan.seriesInserts)) writes.push(db.insert(eventSeries).values(rows))
  // A linked series is rewritten only while it holds the rule the run read and
  // planned its rows from, and is not fixed (#401 m5): an edit since the read
  // keeps the person's rule, and the commit point at the batch's end rolls the
  // run back. A series has one series link, so the plan updates it once.
  for (const { id, fields } of plan.seriesUpdates) {
    const read = readSeries.get(id)
    if (read === undefined) throw new Error(UNREAD_SERIES)
    writes.push(
      db
        .update(eventSeries)
        .set({ ...fields, updatedAt: SERIES_STAMP })
        .where(
          and(
            eq(eventSeries.id, id),
            eq(eventSeries.userId, userId),
            eq(eventSeries.fixed, false),
            // A rebuilt series' rows also rest on the sharing read with it, and
            // every save of a session's sharing stamps its series
            // (cybond-specs#64). To the millisecond, as the sweep's claim compares.
            plan.seriesClears.includes(id)
              ? sql`date_trunc('milliseconds', ${eventSeries.updatedAt}) = ${sql.param(read.updatedAt, eventSeries.updatedAt)}`
              : undefined,
            ruleAsRead(read),
          ),
        ),
    )
  }
  if (plan.settledChoices && plan.settledChoices.length > 0) {
    writes.push(storeReadDates(userId, plan.settledChoices))
  }
  // Neither a rebuild's clear nor an end deletes a row a check-in names (#771,
  // #876). A rebuilt series keeps it: generation's own read sees it kept and puts
  // no second occurrence on its slot. An ended one detaches it right after the
  // DELETE (owner ruling "Detach and keep"): nothing of the series stands past
  // its end, and the row stays as a one-off, named by no link, so no later run
  // reaches it. A Google row beside it on the same slot is accepted.
  const ended = plan.seriesEnds.length > 0 ? inArray(events.seriesId, plan.seriesEnds) : undefined
  const cleared =
    plan.seriesClears.length > 0 ? inArray(events.seriesId, plan.seriesClears) : undefined
  const [free, pending, upcoming] = changeable
  const removable = [pending, upcoming, free, notLinked()]
  const spared = kept.map((row) => row.id)
  if (ended !== undefined || cleared !== undefined) {
    writes.push(
      db
        .delete(events)
        .where(
          and(
            eq(events.userId, userId),
            or(ended, cleared),
            noCheckIn(),
            ...removable,
            ...(spared.length > 0 ? [notInArray(events.id, spared)] : []),
          ),
        ),
    )
  }
  // Under the clear's own condition: a row that started, left the series, or was
  // completed, fixed, linked or checked in since the plan's read stays as it is.
  for (const { id, row } of kept) {
    writes.push(
      db
        .update(events)
        .set(rewrittenRow(row, now))
        .where(
          and(eq(events.id, id), eq(events.userId, userId), cleared, noCheckIn(), ...removable),
        ),
    )
  }
  if (ended !== undefined) {
    writes.push(
      db
        .update(events)
        .set({ seriesId: null, updatedAt: now })
        .where(and(eq(events.userId, userId), ended, hasCheckIn(), ...removable)),
    )
  }
  if (plan.eventDeletes.length > 0) {
    writes.push(
      db.delete(events).where(
        and(
          eq(events.userId, userId),
          ...plannedDeletes(plan),
          ...changeable,
          // Nor a row kept in place above: nothing else fills its start.
          ...(spared.length > 0 ? [notInArray(events.id, spared)] : []),
          // Not edited after the run began (a move mid-run): judged by the run's
          // own `now`, the clock every sync stamp uses, not the database's.
          lte(events.updatedAt, now),
        ),
      ),
    )
    // A kind change's retired row that delete spared (#399): an active link the
    // plan writes onto another target, or none (a fallback), that still names a
    // row the plan deleted names one that became fixed, completed, started,
    // checked in or edited since the read. Moved off it, the link would leave
    // the kept row unlinked beside the new target, so `ln((count(*) = 0)::int)`
    // takes the log of zero (`LATER_GUARD_MISSED`, never the lease guard's
    // division by zero), the whole batch rolls back as a lost lease, and the next
    // run reads the row as kept and detaches the link on it (the plan's `retire`).
    const retargeted = plan.links.flatMap((link) =>
      link.state === 'active' &&
      (link.eventId === null || !plan.eventDeletes.includes(link.eventId))
        ? [link.googleEventId]
        : [],
    )
    const noneSpared = (ids: string[], ...only: SQL[]) =>
      db
        .select({ matched: sql<number>`ln((count(*) = 0)::int)` })
        .from(googleEventLinks)
        .where(
          and(
            ownLinks(userId, calendarId),
            inArray(googleEventLinks.googleEventId, ids),
            eq(googleEventLinks.state, 'active'),
            inArray(googleEventLinks.eventId, plan.eventDeletes),
            ...only,
          ),
        )
    for (const ids of chunks(retargeted)) writes.push(noneSpared(ids))
    // The same for an RDATE Google dropped (cybond-specs#1116): the plan counted
    // its row as gone and may fill that slot from the rule, so a row the delete
    // spared would stand beside its replacement. The next run reads it afresh: a
    // kept row holds the slot, its link detached.
    for (const ids of chunks(plan.linkDeletes)) {
      writes.push(noneSpared(ids, eq(googleEventLinks.etag, RDATE_ETAG)))
    }
    // The links of rows that delete spared (#399): a row it removed took its
    // link's `event_id` with it (ON DELETE SET NULL), so an active link the plan
    // releases or drops that still names a row the plan deleted names one that
    // became fixed, completed, started, checked in or edited since the read. It
    // is left detached, owning its row, never released for another calendar to
    // adopt; the upsert and the drops below write only active links.
    const releasing = [
      ...new Set([
        ...plan.links.flatMap((link) =>
          link.state !== 'active' && link.eventId === null && link.seriesId === null
            ? [link.googleEventId]
            : [],
        ),
        ...plan.linkDeletes,
        ...plan.linkDrops,
      ]),
    ]
    for (const ids of chunks(releasing)) {
      writes.push(
        db
          .update(googleEventLinks)
          .set({ state: 'detached', updatedAt: now })
          .where(
            and(
              ownLinks(userId, calendarId),
              inArray(googleEventLinks.googleEventId, ids),
              eq(googleEventLinks.state, 'active'),
              inArray(googleEventLinks.eventId, plan.eventDeletes),
            ),
          ),
      )
    }
  }
  // A row of a series this batch did not insert names it only while it stands
  // (#399): the person may delete the series after the run's read, and a row
  // naming it would fail the batch on the foreign key. Read at write time, a gone
  // series inserts the row with none, and the DELETE right after takes it out:
  // nothing of a deleted series lands, and its links find no row (`standingRow`).
  const inserted = new Set(plan.seriesInserts.map((series) => series.id))
  const guarded: string[] = []
  const insertRows = plan.eventInserts.map((row) => {
    if (!row.seriesId || inserted.has(row.seriesId)) return row
    // A generated occurrence carries no id of its own: it gets one here, for the DELETE.
    const id = row.id ?? randomUUID()
    guarded.push(id)
    return { ...row, id, seriesId: standingSeries(row.seriesId, userId) }
  })
  for (const rows of chunks(insertRows)) writes.push(db.insert(events).values(rows))
  for (const ids of chunks(guarded)) {
    writes.push(
      db
        .delete(events)
        .where(and(eq(events.userId, userId), inArray(events.id, ids), isNull(events.seriesId))),
    )
  }
  // Adopted rows join their new series (#756): after the series exist, while the
  // row is still linked here (the link deletes below drop its instance link), and
  // never another person's or another calendar's row. Not an edit, so the stamp stays.
  for (const [seriesId, eventIds] of adoptedBySeries(plan.adoptions)) {
    for (const ids of chunks(eventIds)) {
      writes.push(
        db
          .update(events)
          .set({ seriesId })
          .where(
            and(
              eq(events.userId, userId),
              inArray(events.id, ids),
              isNull(events.seriesId),
              inArray(
                events.id,
                db
                  .select({ eventId: googleEventLinks.eventId })
                  .from(googleEventLinks)
                  .where(ownLinks(userId, calendarId)),
              ),
            ),
          ),
      )
    }
  }
  // Dropped links go first (#756): the upsert below may hand one's row to another
  // Google id, and an event is named by one link at most (`event_id` is unique).
  for (const ids of chunks(plan.linkDeletes)) {
    writes.push(
      db
        .delete(googleEventLinks)
        .where(
          and(
            ownLinks(userId, calendarId),
            inArray(googleEventLinks.googleEventId, ids),
            inArray(googleEventLinks.kind, ['instance', 'override']),
            eq(googleEventLinks.state, 'active'),
          ),
        ),
    )
  }
  // The links a full read frees (cybond-specs#62), still as the plan read them: an
  // exception no longer one, or a link the provider's own delete released.
  for (const ids of chunks(plan.linkDrops)) {
    writes.push(
      db
        .delete(googleEventLinks)
        .where(
          and(
            ownLinks(userId, calendarId),
            inArray(googleEventLinks.googleEventId, ids),
            or(
              and(
                eq(googleEventLinks.state, 'active'),
                inArray(googleEventLinks.kind, ['override', 'cancelled']),
              ),
              and(
                ne(googleEventLinks.state, 'active'),
                isNotNull(googleEventLinks.releasedAt),
                ne(googleEventLinks.etag, DESELECTED_ETAG),
              ),
            ),
          ),
        ),
    )
  }
  // A deleted row's slot outlives its fallback master's conversion (#765): the
  // upsert below never writes a link no longer active, so this UPDATE retags a
  // suppressed or detached instance link the person's delete left target-less,
  // never one a Google delete released (that one follows Google). It is the
  // person's delete, so Restore brings it back (#406).
  for (const ids of chunks(plan.instanceRetags)) {
    writes.push(
      db
        .update(googleEventLinks)
        .set({ kind: 'override', state: 'suppressed', suppression: 'deleted', updatedAt: now })
        .where(
          and(
            ownLinks(userId, calendarId),
            inArray(googleEventLinks.googleEventId, ids),
            eq(googleEventLinks.kind, 'instance'),
            inArray(googleEventLinks.state, ['suppressed', 'detached']),
            isNull(googleEventLinks.eventId),
            isNull(googleEventLinks.releasedAt),
          ),
        ),
    )
  }
  for (const rows of chunks(plan.links)) {
    writes.push(
      db
        .insert(googleEventLinks)
        // Stamped with the run's `now`, as its rows are, so a later edit of a row shows (#733).
        .values(
          rows.map(({ keepsEdit, ...link }) => ({
            ...link,
            // Named on every row, so a link with none writes NULL, never `default` (#406).
            suppression: link.suppression ?? null,
            ...standingRow(link, userId, inserted),
            exdates: [...link.exdates],
            userId,
            calendarId,
            updatedAt: keepsEdit ? beforeRowStamp(link.eventId!, userId, now) : now,
          })),
        )
        .onConflictDoUpdate({
          target: [
            googleEventLinks.userId,
            googleEventLinks.calendarId,
            googleEventLinks.googleEventId,
          ],
          set: {
            kind: sql`excluded.kind`,
            state: sql`excluded.state`,
            suppression: sql`excluded.suppression`,
            eventId: sql`excluded.event_id`,
            seriesId: sql`excluded.series_id`,
            recurringEventId: sql`excluded.recurring_event_id`,
            originalStartAt: sql`excluded.original_start_at`,
            etag: sql`excluded.etag`,
            exdates: sql`excluded.exdates`,
            expandedThrough: sql`excluded.expanded_through`,
            // A stored iCalUID is never cleared by an item Google sent without one.
            icalUid: sql`coalesce(excluded.ical_uid, ${googleEventLinks.icalUid})`,
            // A release (a deleted series' link, #377) is never undone by a later write.
            releasedAt: sql`coalesce(excluded.released_at, ${googleEventLinks.releasedAt})`,
            updatedAt: sql`excluded.updated_at`,
          },
          // A stored link no longer active (detached by a deselect, or suppressed,
          // since the state read) keeps every column: the sync never writes it.
          setWhere: sql`${googleEventLinks.state} = 'active'`,
        }),
    )
  }
  // After the link upserts, inserted or upserted alike (an RDATE link a Google
  // exception takes over is a fresh insert), and before the updates, by their
  // own `changeable` predicate: the link of a row the batch would rewrite from
  // its own Google item that became fixed or completed after the state read,
  // or started by the batch's own instant (#421), is left detached, as the plan
  // detaches one it reads that way (#419). An adoption's update is the series'
  // text, and its link stays as the plan wrote it (#756).
  const rewritten = [...new Set(plan.eventUpdates.flatMap((u) => (u.adoption ? [] : [u.id])))]
  for (const ids of chunks(rewritten)) {
    const live = db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.id, googleEventLinks.eventId), eq(events.userId, userId), ...changeable))
    writes.push(
      db
        .update(googleEventLinks)
        .set({ state: 'detached', updatedAt: now })
        .where(
          and(
            ownLinks(userId, calendarId),
            inArray(googleEventLinks.eventId, ids),
            eq(googleEventLinks.state, 'active'),
            notExists(live),
          ),
        ),
    )
  }
  // The update's own guards: the same `changeable` rule, so a row whose link the
  // detach above left alone is rewritten. The delete's stamp guard too: a row
  // the person edits while the run is in flight stays (#777), and its link takes
  // Google's etag, as a row edited after a sync does. A changed start re-arms the
  // reminder, as the app's own moves do; an adoption's text may carry no start.
  for (const { id, fields } of plan.eventUpdates) {
    const rearmed = fields.startAt
      ? { reminderSentAt: rearmedReminderSentAt(events.startAt, fields.startAt) }
      : {}
    writes.push(
      db
        .update(events)
        .set({ ...fields, ...rearmed, updatedAt: now })
        .where(
          and(
            eq(events.id, id),
            eq(events.userId, userId),
            ...changeable,
            lte(events.updatedAt, now),
          ),
        ),
    )
  }
  // The iCalUID backfill (#377): a stored link's null uid, of any state, so a
  // detached one the upsert above leaves alone still owns its meeting by uid.
  for (const fills of chunks(plan.uidFills)) {
    const whens = fills.map((fill) => sql`when ${fill.googleEventId} then ${fill.icalUid}`)
    writes.push(
      db
        .update(googleEventLinks)
        .set({
          icalUid: sql`case ${googleEventLinks.googleEventId} ${sql.join(whens, sql` `)} end`,
        })
        .where(
          and(
            ownLinks(userId, calendarId),
            isNull(googleEventLinks.icalUid),
            inArray(
              googleEventLinks.googleEventId,
              fills.map((fill) => fill.googleEventId),
            ),
          ),
        ),
    )
  }
  // The series commit point (#401 m5), last so every series write is behind it.
  // neon-http reads no rowcount, so a series update that missed (its rule edited,
  // or the series fixed, since the read) shows as a row still standing that this
  // transaction did not write: `ln(0)` (`LATER_GUARD_MISSED`) rolls the whole
  // batch back as a lost lease, and the next run plans from the edit. A series
  // deleted since the read selects no row, and #399's guards stand.
  for (const ids of chunks(plan.seriesUpdates.map((update) => update.id))) {
    writes.push(
      db
        .select({ held: sql<number>`ln((${eventSeries}.xmin = pg_current_xact_id()::xid)::int)` })
        .from(eventSeries)
        .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, ids))),
    )
  }
  return [
    lockPerson(userId),
    db
      .with(guard)
      .select({ matched: sql<number>`1 / count(*)` })
      .from(guard),
    ...writes,
  ]
}

/**
 * A series this batch did not insert, read at write time (#399): null once the
 * person deleted it after the run's read.
 */
function standingSeries(seriesId: string, userId: string): SQL {
  return sql`(select ${eventSeries.id} from ${eventSeries} where ${and(
    eq(eventSeries.id, seriesId),
    eq(eventSeries.userId, userId),
  )})`
}

/**
 * A link stamp just before its row's own (#908), so `readTargets` still reads
 * the row as edited after the sync's last write. `now` once the row is gone.
 */
function beforeRowStamp(eventId: string, userId: string, now: Date): SQL {
  return sql`coalesce((select ${events.updatedAt} - interval '1 millisecond' from ${events} where ${and(
    eq(events.id, eventId),
    eq(events.userId, userId),
  )}), ${sql.param(now, googleEventLinks.updatedAt)})`
}

/**
 * A link's target, written only while it stands (#399): the person may delete
 * its row, or its series, after the run's read, and a link naming one gone by
 * the batch would fail it on the foreign key. Read at write time, a gone target
 * is written as none and leaves an active link suppressed, as the person's
 * delete between runs does. A series this batch inserts stands.
 */
function standingRow(
  link: SyncPlan['links'][number],
  userId: string,
  inserted: ReadonlySet<string>,
): {
  readonly eventId?: SQL
  readonly seriesId?: SQL
  readonly state?: SQL
  readonly suppression?: SQL
} {
  if (link.eventId !== null) {
    const row = sql`(select ${events.id} from ${events} where ${and(
      eq(events.id, link.eventId),
      eq(events.userId, userId),
    )})`
    return { eventId: row, ...standingState(link, row) }
  }
  if (link.seriesId === null || inserted.has(link.seriesId)) return {}
  const series = standingSeries(link.seriesId, userId)
  return { seriesId: series, ...standingState(link, series) }
}

/**
 * An active link's state on its target read at write time: suppressed once it
 * is gone, as the person's delete, which Restore brings back (#406).
 */
function standingState(
  link: SyncPlan['links'][number],
  target: SQL,
): { readonly state?: SQL; readonly suppression?: SQL } {
  return link.state === 'active'
    ? {
        state: sql`case when ${target} is null then 'suppressed' else 'active' end`,
        suppression: sql`case when ${target} is null then 'deleted' end`,
      }
    : {}
}

/** The run after its claim: list, read, expand, plan, write. */
async function run(
  userId: string,
  calendarId: string,
  lease: Date,
  now: Date,
  claimed: {
    readonly syncToken: string | null
    readonly firstSyncedAt: Date | null
    readonly timeZone: string | null
    readonly backgroundColor: string | null
    readonly adoptCursorReleasedAt: Date | null
    readonly adoptCursorLinkId: string | null
    readonly lastSummary: GoogleImportSummary | null
    /** What the run before this one failed with, or null when it did not. */
    readonly lastError: string | null
    /** When the calendar was added. */
    readonly createdAt: Date
  },
  readCalendarList: CalendarListReader,
  leaseMs: number,
): Promise<GoogleImportSummary> {
  const timeZone = claimed.timeZone ?? FALLBACK_TIME_ZONE
  const reader = readerFor(userId, providerOf(calendarId))
  const backgroundColor =
    claimed.backgroundColor === null
      ? await backfillColor(userId, calendarId, readCalendarList)
      : null
  const firstSync = claimed.firstSyncedAt === null
  // Read before the list: whether this run must list in full to backfill
  // iCalUIDs (#377) turns on the stored links (`needsUidBackfill` says why it is bounded).
  const before = await at('read', () => readState(userId, calendarId, now))
  const uidBackfilled = claimed.lastSummary?.uidBackfilled
  const uidBackfill = claimed.syncToken !== null && needsUidBackfill(before, now, uidBackfilled)
  // A raised mapper (#756) lists in full once, so a fallback master it now repeats
  // is remapped and its rows adopted; its etag is unchanged, so no delta brings it.
  const remap = claimed.syncToken !== null && needsRemap(before, claimed.lastSummary?.mapperVersion)
  // Adoption (#377): a copy this calendar skipped while another calendar owned
  // its meeting is never in its delta again, so each meeting released past its
  // cursor is looked up by iCalUID (by Google id when it has none, #740). Its
  // page is read before the list: a page that
  // reaches `MAX_ADOPTIONS_PER_RUN` lists in full instead (keeping the token, as
  // the backfill list does), which holds every copy and moves every deselected
  // link through the donor read in one run. A run that lists in full anyway (no
  // token, the backfill, a calendar that never finished a run) reads no page.
  const firstSyncedAt = claimed.firstSyncedAt
  const page =
    claimed.syncToken === null || uidBackfill || remap || firstSyncedAt === null
      ? null
      : adoptionPage(
          await at('read', () =>
            readAdoptable(userId, calendarId, adoptStart({ ...claimed, firstSyncedAt })),
          ),
          now.getTime() - ADOPT_SETTLE_MS,
        )
  const adoptionList = page !== null && page.uids.length + page.ids.length >= MAX_ADOPTIONS_PER_RUN
  const keepToken = uidBackfill || remap || adoptionList
  const delta = await listChanges(reader, calendarId, keepToken ? null : claimed.syncToken, now)
  // A delta listing a fallback master that now maps (#756), its own or one it
  // takes from a deselected calendar (#377 move), with a row to adopt is listed
  // again in full, keeping its token as the remap's list does: only a full list
  // adopts the master's rows as plain occurrences (`needsAdoptionList`).
  const adoptionRelist =
    !delta.fullList &&
    (await at('read', () =>
      needsRelist(userId, calendarId, delta.items, before.links, timeZone, now),
    ))
  const listedChanges = adoptionRelist ? await listChanges(reader, calendarId, null, now) : delta
  const { nextSyncToken, fullList } = listedChanges
  // A broken read can answer as an empty calendar, and would take every imported
  // event away: the first such list fails the run, and only one right after it
  // that is empty too is believed. Any other outcome in between starts over.
  // Outlook only: Google's empty list is believed at once, as it always was.
  if (
    providerOf(calendarId) === 'outlook' &&
    fullList &&
    listedChanges.items.length === 0 &&
    claimed.lastError !== EMPTY_LIST_ERROR &&
    holdsListed(before, now)
  ) {
    throw new StageError('list', new EmptyListError())
  }
  // Such a provider's list proves only what it holds: what it left out is asked
  // about by id, and a released link whose item is back starts over as a new one.
  const confirmed = await confirmAbsent(reader, calendarId, listedChanges.items, before, now)
  const changes =
    confirmed.length > 0 ? [...listedChanges.items, ...confirmed] : listedChanges.items
  const fullReads = reader.confirmAbsent && {
    revived: revivedLinks(changes, before.links),
    since: claimed.createdAt,
  }
  const stored = fullReads ? withoutLinks(before, fullReads.revived) : before
  // A full list holds every copy already, so it looks nothing up, and raises the
  // cursor past every settled release (`fullListCursor`); a delta passes its page's.
  // (A page that reached the cap listed in full.)
  const adoptable: Adoptable =
    page === null || fullList ? { uids: [], ids: [], cursor: null } : page
  const lookedUp = await at('list', () => lookUpAdoptable(reader, calendarId, adoptable))
  const listedItems = withAdopted(changes, lookedUp.items)
  // Each meeting Google answered for is listed whole: an unlisted child of it is
  // no exception. A skipped lookup listed nothing, so it proves nothing (#744).
  const wholeUids = new Set(lookedUp.found)
  const { items, ...state } = await at('read', async () => {
    const copies = await readCopies(userId, calendarId, listedItems)
    const owned = await readUidOwners(userId, calendarId, listedItems)
    const released = await readReleasedKept(userId, listedItems, now)
    const kept = withoutCopies(
      listedItems,
      stored.links,
      copies,
      owned,
      released.overrides,
      timeZone,
    )
    const donated = await readDonors(userId, calendarId, kept, now)
    const series = new Map([
      ...stored.series,
      ...donated.series.map((row) => [row.id, row] as const),
    ])
    // A child under a donor series looks its slot up there (#377 move).
    const merged = withDonors(
      kept,
      [],
      stored.links,
      donated.donors,
      timeZone,
      listedWhole({ fullList, wholeUids }),
    )
    const held = await readSlotRows(userId, kept, { links: merged.links, series }, timeZone)
    return {
      ...stored,
      series,
      donors: donated.donors,
      releasedKept: released.starts,
      releasedFixed: released.fixed,
      releasedSpans: released.spans,
      // Slot rows first, so a target they also hold keeps its mark (#901).
      events: new Map([
        ...held.map((row) => [row.id, row] as const),
        ...stored.events,
        ...donated.events.map((row) => [row.id, row] as const),
      ]),
      items: kept,
      seriesMatches: firstSync
        ? await readSeriesMatches(userId, kept, timeZone)
        : new Map<string, string>(),
    }
  })
  const expansions: FetchedExpansion[] = await at('expand', async () => {
    const out: FetchedExpansion[] = []
    const due = fallbackExpansions(items, state.links, timeZone, now, fullList, fullReads !== null)
    for (const expansion of due) {
      const instances = await reader.listInstances({
        calendarId,
        eventId: expansion.masterId,
        timeMin: expansion.from,
        timeMax: expansion.through,
      })
      out.push({ ...expansion, instances })
    }
    return out
  })
  // After the expansions: a fallback master's instances are candidates too (#415).
  const matches = firstSync
    ? await at('read', () => readMatches(userId, items, expansions, timeZone))
    : new Map<string, string>()
  const planned = await at('plan', async () =>
    planSync({
      userId,
      calendarId,
      now,
      timeZone,
      firstSync,
      fullList,
      items,
      wholeUids,
      ...state,
      matches,
      expansions,
      ...(fullReads && { fullReads }),
      newId: randomUUID,
    }),
  )
  const generated = await at('generate', () => generate(planned, now))
  // After the series rows: a save that stores a choice stamps its series, so the
  // batch takes nothing planned from a choice read before it.
  const sharing = await at('read', () => readSharing(userId, planned, state.series, now))
  const merged = await at('plan', async () =>
    withGenerations(planned, generated, sharing, refillRows(planned, sharing)),
  )
  const { kept, inserts } = await at('read', () =>
    splitReminded(userId, merged, now, lease, leaseMs),
  )
  const plan = { ...merged, eventInserts: [...inserts] }
  // A list forced only by the backfill, the remap, a full adoption page or a
  // fallback master the delta brought back as a series keeps its prior token, so
  // the next run re-reads the delta since it: a change it holds is never lost to
  // the forced list. That run lists from the token: this list filled or
  // retired every link `needsUidBackfill` asked about and stored that it ran (an
  // item Google sends no iCalUID never asks again, #736), stored the current
  // mapper version, and the cursor passed the page.
  const keptToken = keepToken || adoptionRelist ? claimed.syncToken! : nextSyncToken
  await at('write', () =>
    db.batch(
      batchOf(
        userId,
        calendarId,
        lease,
        now,
        keptToken,
        plan,
        backgroundColor,
        claimed.lastSummary,
        {
          adoptCursor: fullList
            ? fullListCursor(
                adoptStart({ ...claimed, firstSyncedAt: firstSyncedAt ?? now }),
                page?.cursor ?? null,
                now,
              )
            : adoptable.cursor,
          uidBackfilled: uidBackfill || uidBackfilled === true,
        },
        leaseMs,
        state.series,
        kept,
      ),
    ),
  )
  logger.info(
    {
      userId,
      items: listedChanges.items.length,
      adoptLookups: adoptable.uids.length,
      adoptIdLookups: adoptable.ids.length,
      adoptLookupsSkipped: lookedUp.skipped,
      adoptionList,
      adoptionRelist,
      adopted: listedItems.length - changes.length,
      confirmed: confirmed.length,
      copies: listedItems.length - items.length,
      expansions: expansions.length,
      fallbackReasons: plan.fallbackReasons,
      links: plan.links.length,
      moved: plan.moves.length,
      remap,
      uidBackfill,
      uidFills: plan.uidFills.length,
      unknownKinds: plan.unknownKinds,
      ...plan.summary,
    },
    'Google calendar synced',
  )
  return plan.summary
}

/**
 * Syncs one of `userId`'s selected Google calendars into Cybond, once. Claims
 * the calendar's lease first (a held lease or an unselected calendar skips the
 * run); on a failure records `stage:errorName` in `last_error` and keeps the
 * old token; always releases the lease it claimed, and only that one.
 * `readCalendarList` serves the colour backfill: a round passes its one shared
 * reader (runs.ts); alone, the run reads calendarList at most once. `leaseMs`
 * is how long the claim holds: a round's time left, whole milliseconds, at
 * least one and never more than `SYNC_LEASE_MS` (#407, #411). A run that
 * outlives it before its batch starts writes nothing and records
 * `SYNC_LEASE_EXPIRED_ERROR`; a batch that then waits for a lock is still judged
 * at its start.
 */
export async function syncGoogleCalendar(
  userId: string,
  calendarId: string,
  now: Date,
  readCalendarList: CalendarListReader = calendarListOnce(userId),
  leaseMs = SYNC_LEASE_MS,
): Promise<SyncOutcome> {
  const own = ownCalendar(userId, calendarId)
  const holdMs = Math.min(SYNC_LEASE_MS, Math.max(1, Math.ceil(leaseMs)))
  // The lease is set and judged by the database's clock, never the caller's
  // `now`, cut to milliseconds so the value read back compares equal later.
  const [claimed] = await db
    .update(googleImportCalendars)
    .set({
      syncLockedUntil: sql`date_trunc('milliseconds', now() + interval '${sql.raw(String(holdMs))} milliseconds')`,
    })
    .where(
      and(
        own,
        eq(googleImportCalendars.selected, true),
        or(
          isNull(googleImportCalendars.syncLockedUntil),
          lt(googleImportCalendars.syncLockedUntil, sql`now()`),
        ),
      ),
    )
    .returning({
      lease: googleImportCalendars.syncLockedUntil,
      syncToken: googleImportCalendars.syncToken,
      firstSyncedAt: googleImportCalendars.firstSyncedAt,
      timeZone: googleImportCalendars.timeZone,
      backgroundColor: googleImportCalendars.backgroundColor,
      adoptCursorReleasedAt: googleImportCalendars.adoptCursorReleasedAt,
      adoptCursorLinkId: googleImportCalendars.adoptCursorLinkId,
      lastSummary: googleImportCalendars.lastSummary,
      lastError: googleImportCalendars.lastError,
      createdAt: googleImportCalendars.createdAt,
    })
  if (!claimed) {
    logger.info({ userId }, 'Google calendar sync skipped: not selected or leased')
    return { kind: 'skipped' }
  }
  // Just set to a non-null instant by the claim above.
  const lease = claimed.lease!
  const held = and(own, eq(googleImportCalendars.syncLockedUntil, lease))
  try {
    return {
      kind: 'synced',
      summary: await run(userId, calendarId, lease, now, claimed, readCalendarList, holdMs),
    }
  } catch (err) {
    // Every step of the run is staged; anything else (the success log) is the batch's.
    const { stage, original }: { readonly stage: Stage; readonly original: unknown } =
      err instanceof StageError ? err : { stage: 'write', original: err }
    if (stage === 'write' && sqlState(original) === LATER_GUARD_MISSED) {
      // A donor link moved on, a kind change's retired row was spared, or a
      // linked series was edited or fixed, since the read (#377, #399, #401 m5);
      // nothing applied, and the next run reads again.
      // The lease guard ran first and passed, so the lease was live: never a
      // LeaseExpired, and no last_error of this run's.
      logger.info({ userId }, 'Google calendar sync lost its lease')
      return { kind: 'lost-lease' }
    }
    if (stage === 'write' && sqlState(original) === DIVISION_BY_ZERO) {
      // The lease guard matched no row, so nothing applied. When the lease is
      // still this run's, still selected, and had run out when the batch ran,
      // the run outlived it: record that, so the person sees it and the
      // on-demand sync backs off (#407 review). Otherwise another run holds the
      // calendar now, or it was deselected: not ours to write.
      if (await recordLeaseExpired(held, now, userId)) {
        logger.error(
          { userId, stage: 'write', errorName: LEASE_EXPIRED_NAME },
          'Google calendar sync failed',
        )
        return { kind: 'failed', error: SYNC_LEASE_EXPIRED_ERROR }
      }
      logger.info({ userId }, 'Google calendar sync lost its lease')
      return { kind: 'lost-lease' }
    }
    const name = failureName(original)
    const error = `${stage}:${name}`.slice(0, MAX_IMPORT_ERROR_LENGTH)
    logger.error(
      { userId, stage, errorName: name, ...importErrorFields(original) },
      'Google calendar sync failed',
    )
    // The failure is the outcome: a failed write of its record only logs (#401 m9).
    await bestEffort(
      db
        .update(googleImportCalendars)
        .set({ lastError: error, lastErrorAt: now, updatedAt: now })
        .where(and(held, eq(googleImportCalendars.selected, true))),
      userId,
      'Google calendar sync could not store its failure',
    )
    return { kind: 'failed', error }
  } finally {
    // A failed release never masks the outcome; the lease lapses on its own (#401 m9).
    await bestEffort(
      db.update(googleImportCalendars).set({ syncLockedUntil: null }).where(held),
      userId,
      'Google calendar sync lease release failed',
    )
  }
}

/**
 * Records `SYNC_LEASE_EXPIRED_ERROR` on the calendar while `held` (still this
 * run's lease value) is selected and its lease has run out; whether it did.
 * Best-effort, as every failure record is (#401 m9): a failed write logs the
 * class name only and reads as not recorded, so the run ends as a lost lease.
 */
async function recordLeaseExpired(
  held: SQL | undefined,
  now: Date,
  userId: string,
): Promise<boolean> {
  try {
    const [expired] = await db
      .update(googleImportCalendars)
      .set({ lastError: SYNC_LEASE_EXPIRED_ERROR, lastErrorAt: now, updatedAt: now })
      .where(
        and(
          held,
          eq(googleImportCalendars.selected, true),
          lte(googleImportCalendars.syncLockedUntil, sql`now()`),
        ),
      )
      .returning({ userId: googleImportCalendars.userId })
    return expired !== undefined
  } catch (err) {
    logger.error(
      { userId, errorName: failureName(err) },
      'Google calendar sync could not store its failure',
    )
    return false
  }
}

/**
 * Runs a bookkeeping write whose failure must not replace the run's outcome:
 * it logs the class name only, never the calendar id or the error's text.
 */
async function bestEffort(
  write: PromiseLike<unknown>,
  userId: string,
  message: string,
): Promise<void> {
  try {
    await write
  } catch (err) {
    logger.error({ userId, errorName: failureName(err) }, message)
  }
}
