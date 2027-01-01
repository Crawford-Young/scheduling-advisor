// Plain module — deliberately NO 'use server' directive. Every export from a
// 'use server' file is a client-callable POST endpoint; `generateEvents`
// takes a caller-supplied `userId`, and `planSeriesGeneration` trusts a
// caller-supplied series row (its rows stamp `userId` straight from the row) —
// either reached as an endpoint is arbitrary cross-user event injection. Import-only surface:
// only `src/server/actions/event-generation.ts`'s zero-arg, auth-derived
// `safeGenerateEvents()`, the series create and rule edit (plain, server-only,
// `src/server/core/series.ts`) and the Google import sync (plain, server-only,
// src/server/google-import) may call in. The sweep's own write lives in `src/server/guarded-generation.ts`,
// plain and import-only for the same reason.
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { and, eq, gte, inArray, isNotNull, lt, or, sql } from 'drizzle-orm'
import { dropMarks } from '@/lib/edited-marks'
import { importStamp, isSkippedDay } from '@/lib/import-origin'
import { logger } from '@/lib/logger'
import { parseStoredDetails, storedBlockShares } from '@/lib/schemas/detail-blocks'
import { mergeRoots } from '@/lib/series-merge'
import { hasCheckIn } from '@/server/check-in-kept'
import {
  importedAllDaySpans,
  importedFixedRows,
  importedSkipSlots,
  keptInstanceStarts,
} from '@/server/google-import/skip-slots'
import {
  writeRestored,
  writeGuardedGenerations,
  type GuardedWrite,
} from '@/server/guarded-generation'
import { seriesFamilyOf } from '@/server/queries/series-family'
import {
  countedSessions,
  sharingChoicesOf,
  storedSessionsOf,
  type SettledDates,
} from '@/server/sharing-choice-rows'
import {
  DEFAULT_TIME_ZONE,
  generateSeriesSeeds,
  localDayKeys,
  localDayStart,
  nearestSlot,
  nextGeneratedThrough,
  onStoredSlot,
  plansDayOf,
  resolveGenerationWindow,
  ruleEditWindow,
  skippedDays,
  type GenerationWindow,
  type KeptSlotStart,
  type KeptSpan,
} from '@/lib/series-generation'
import {
  pairSessions,
  type PlannedTime,
  type SessionPairing,
  type StoredSession,
} from '@/lib/series-match'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import { heldBeside, type SharedByStart, type SharedParts } from '@/lib/sharing-strictness'
import {
  applyChoices,
  type SessionSharingChoice,
  type StoredSession as SharedSession,
} from '@/lib/session-sharing'

type SeriesRow = (typeof eventSeries)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
/**
 * The series a plan is worked out for. The stamps are never read: the import
 * plans a new series without them (#545).
 */
type PlannedSeries = Omit<SeriesRow, 'createdAt' | 'updatedAt'>

/** One of the series' rows in the window, as the plan dedupes against it. */
interface WindowRow {
  /** Read for a rebuild alone, which names the rows it pairs. */
  readonly id?: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly fixed: boolean
  readonly status: (typeof events)['$inferSelect']['status']
  /** The `hasCheckIn` column: `true` when a check-in names the row, as the driver reads it. */
  readonly checkedIn: unknown
  readonly seriesId: string | null
  readonly seriesSlot: number
  /** The Google day it stands for (cybond-specs#91); null when not known. */
  readonly importDay: string | null
  /** Where it began before a person first moved it; null when nobody did. */
  readonly movedFromAt?: Date | null
  readonly visibility: SharedParts['visibility']
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  /** Its stored blocks, read for a moved row alone. */
  readonly details: unknown
}

/** The rows that started before the window, and the window's first local day (#291, #301). */
interface StartedRows {
  readonly dayStart: Date
  readonly rows: readonly StartedRow[]
}
type StartedRow = Omit<WindowRow, 'status' | 'checkedIn' | 'importDay' | keyof SharedParts>

/** The columns a window row is read with. */
function windowColumns() {
  return {
    visibility: events.visibility,
    locationVisible: events.locationVisible,
    descriptionVisible: events.descriptionVisible,
    details:
      sql<unknown>`case when ${events.movedFromAt} is not null then ${events.details} end`.mapWith(
        events.details,
      ),
    startAt: events.startAt,
    endAt: events.endAt,
    allDay: events.allDay,
    fixed: events.fixed,
    status: events.status,
    checkedIn: hasCheckIn(),
    seriesId: events.seriesId,
    seriesSlot: events.seriesSlot,
    movedFromAt: events.movedFromAt,
    importDay: events.importDay,
  }
}

/** The rows that start in the window, or were moved from a start in it. */
function inWindow(window: GenerationWindow) {
  return or(
    and(gte(events.startAt, window.from), lt(events.startAt, window.to)),
    and(gte(events.movedFromAt, window.from), lt(events.movedFromAt, window.to)),
  )
}

/** A session that stays and takes the number of the time it is paired with. */
export interface RenumberedSession {
  readonly id: string
  readonly slot: number
}

/** The rows a generation inserts and the mark it leaves, worked out before any write. */
export interface GenerationPlan {
  readonly rows: EventInsert[]
  readonly generatedThrough: Date
  /** The dates each sharing choice holds from now on, by its id, for those that changed. */
  readonly heldDates?: SettledDates
  /** A rebuild's: which stored session each time was paired with (`pairSessions`). */
  readonly pairing?: SessionPairing
  readonly renumbered?: readonly RenumberedSession[]
  /**
   * The moved sessions that stay where they stand, for `heldBeside`. The plan's
   * own rows are held already: a caller that sets their sharing holds them again.
   */
  readonly beside?: SharedByStart
}

export interface GenerationOptions {
  /**
   * The sharing chosen for single sessions of the series (cybond-specs#64):
   * each planned row is held to the choices that map to it. `'afterwards'` for
   * a caller that changes the planned rows' sharing first and applies the
   * choices itself; a new series has none.
   */
  readonly sharingChoices: readonly SessionSharingChoice[] | 'afterwards'
  /**
   * A rule edit's rebuild (#285): a slot of a local day that still holds a
   * FIXED pending occurrence of the series gets no new one, whatever the new
   * time; the day's other slots do (cybond-specs#58). An all-day
   * one holds its stored span instead of its start's local day (#291). Off for
   * the sweep, where a fixed occurrence holds only its own instant. It relies
   * on `skipStartedDay` being passed with it (#373): only that read sees an
   * all-day occurrence under way from before the window's first local day, so
   * alone it leaves such a span unheld. Every rebuild of an existing series
   * passes the two together; a new series (the import's first plan) has no
   * rows to read and passes `skipFixedDays` alone.
   */
  readonly skipFixedDays?: boolean
  /**
   * A rule edit's rebuild (#291): the window's first local day gets no new
   * occurrence when one of the series' already started on it. The edit's DELETE
   * and the read below both look past `now`, so that occurrence is neither
   * removed nor seen, and the new rule's slot later the same day would land
   * beside it. Any status counts: a series holds one occurrence a day and slot,
   * done or not, so a day's other slots are still made (cybond-specs#58). An all-day one that began before that day and is still under way
   * holds its own span instead (#301). Off for the sweep, whose mark already
   * covers the day.
   */
  readonly skipStartedDay?: boolean
  /**
   * A rule edit planned before its one write (#295): the rows are read as that
   * write's DELETE will leave them. A pending row starting after `after` is
   * removed, unless it is fixed and `keepFixed` (the series row is not fixed
   * itself), so it neither dedupes its slot nor holds its day. A row a
   * check-in names is never removed (#771, `noCheckIn` in
   * src/server/check-in-kept.ts, in both rebuilds' DELETE), nor is a completed
   * one (#797: both DELETEs take pending rows alone): it takes its own
   * instant, so no second occurrence lands on it, and, unless it is kept as
   * fixed, holds no day, as a kept linked row does. One a person moved also
   * holds the day it came from (`movedFromAt`), while the rule plans that day.
   *
   * `keptStartAtMs` (#416): the instants, as epoch milliseconds, taken for a
   * reason the read here cannot see. A rule edit's DELETE keeps every event a
   * Google link points at (`linkedStartsAfter`,
   * src/server/google-import/skip-slots.ts), and so does a sync's series clear
   * (`keptStartAtMs` in src/server/google-import/plan.ts, #475). Both add the
   * off-rule rows an adoption kept outside the series (#904), and a rule edit
   * what an ended copy of the meeting still fills (#900, `keptInstanceStarts`),
   * which a sync has in `skipStartAtMs`. No new occurrence lands on one, and
   * from here none holds a day.
   */
  readonly replacing?: {
    readonly after: Date
    readonly keepFixed: boolean
    readonly keptStartAtMs?: ReadonlySet<number>
    /** The row the caller moves itself: it is paired with no time. */
    readonly movedId?: string
    /**
     * The series before the edit. Of two sessions of one time on one day, the one
     * standing where it makes them has the time, and one moved there by hand not.
     */
    readonly stored?: PlannedSeries
  }
  /**
   * An imported series' slots Google does not hold (cybond-specs#44): its
   * EXDATEs and the original slots of its cancelled and overridden instances,
   * as epoch milliseconds. A slot exactly on one gets no occurrence. Read from
   * `google_event_links` by `importedSkipSlots` for the sweep and a rule edit,
   * and by the sync. A caller with no `replacing` adds its kept starts here: the
   * sweep those of `keptInstanceStarts` (#900, #904), a sync's new series its
   * `keptStartAtMs`. `importedSkipSlots` also has the original slots of detached
   * `instance` links (#898) and what an ended copy of the meeting kept (#900):
   * its overrides' original slots and the starts of its timed fixed rows.
   */
  readonly skipStartAtMs?: ReadonlySet<number>
  /**
   * An imported series' skipped slots by local day (#518): the days, as
   * `localDayKeys` keys (`skippedDays`), of the slots Google does not hold. A
   * slot on one gets no occurrence whatever its time, so a new time never
   * fills a day Google skips, nor stands beside an override on its original
   * day. A rule edit's rebuild and the sweep pass both (#569), from every slot
   * of `importedSkipSlots`, so those of detached `instance` links and of an
   * ended copy hold their whole day too. The sync writes the series from Google,
   * so its own slots hold instants alone: it passes only the days of the timed
   * fixed rows an ended series of the meeting left (#898).
   */
  readonly skipLocalDays?: ReadonlySet<string>
  /**
   * A Google rebuild's kept rows (`newZoneKeptSlots`, src/server/google-import/plan.ts),
   * each holding its own time of its local day: no second occurrence of that
   * time is made there, whatever its start, and the day's other times still are
   * (cybond-specs#58).
   */
  readonly keptSlotStarts?: readonly KeptSlotStart[]
  /**
   * The spans of the fixed all-day rows an ended copy of the meeting left (#898),
   * out of this series, so the read here cannot see them: held as the series' own
   * are, by the instants inside. From `importedAllDaySpans` for the sweep and a
   * rule edit, and from the sync's own read.
   */
  readonly keptAllDaySpans?: readonly KeptSpan[]
  /**
   * A weekday-scoped rule edit (cybond-specs#46): only this weekday's days
   * (0 = Sunday, in the series' zone) are planned; the rest keep their rows.
   */
  readonly onlyWeekday?: number
  /** A slot-scoped rule edit (cybond-specs#58): only these slots are planned. */
  readonly onlySlots?: readonly number[]
  /** The ids of rows the plan does not count: they stay beside what it makes. */
  readonly leftOut?: ReadonlySet<string>
}

/**
 * One series' generation, read but not written: the rows to insert and the
 * mark to store, `nextGeneratedThrough` (a mark that never moves backwards,
 * moved on even when no row is due, so a repeat at the same instant adds
 * nothing). The callers write it themselves, each in its own statement or
 * batch: a create (src/server/core/series.ts) inserts the row already marked
 * and its occurrences in one batch (#375), a rule edit sends both with its own
 * series UPDATE and DELETE (#295), and the sweep below plans from one read of
 * every series' rows (`planFromRows`) and writes through
 * `writeGuardedGenerations` (#386, cybond-specs#53).
 *
 * Dedupe guard: an existing event within the window, of any status, counts
 * as "already generated" when it carries this series' `seriesId` (#797: a
 * completed one was missed while the read took pending rows alone, so a rule
 * edit put a second row on its slot), or that of a series merged into it, at
 * any depth (cybond-specs#57): a merge leaves a source's upcoming event that
 * is done or checked in on the source, so the merged series' rebuild gives
 * its slot no twin. The same family is read for `skipStartedDay`. A session a
 * person moved is still the session of the day it came from (`movedFromAt`):
 * that day gets no second one while the rule plans it, wherever the session
 * stands now, in the window or out of it. (The old
 * 0021-transition `activityId` arm went with the column in migration 0028:
 * rows from the retired activity-schedule sweep all lie months in the past,
 * outside any window this generates into.)
 *
 * `window` overrides the sliding 8-week window: `createDaySeries` passes the
 * dragged span itself (cybond-specs#26), so dragged days already behind `now`,
 * or past the 8-week horizon, still generate.
 */
export async function planSeriesGeneration(
  series: PlannedSeries,
  now: Date,
  window: GenerationWindow = resolveGenerationWindow(now),
  options: GenerationOptions,
): Promise<GenerationPlan> {
  const existingRows: readonly WindowRow[] = await db
    .select({
      ...windowColumns(),
      ...((options.replacing ?? options.leftOut) && { id: events.id }),
    })
    .from(events)
    .where(
      and(
        eq(events.userId, series.userId),
        inWindow(window),
        inArray(events.seriesId, seriesFamilyOf([series.id], series.userId)),
      ),
    )
  const started =
    options.skipStartedDay === true ? await readStartedRows(series, window) : undefined
  const stored = options.replacing?.stored
  const rows = stored === undefined ? existingRows : standingFirst(stored, existingRows)
  return planFromRows(series, window, options, rows, started)
}

/** `rows`, those standing on their stored time first, then by start: a read has no order. */
function standingFirst(stored: PlannedSeries, rows: readonly WindowRow[]): readonly WindowRow[] {
  const inOrder = [...rows].sort(
    (a, b) => Number(a.startAt) - Number(b.startAt) || String(a.id).localeCompare(String(b.id)),
  )
  const stands = new Set(
    inOrder.filter((row) => row.seriesId === stored.id && onStoredSlot(stored, row)),
  )
  return [...stands, ...inOrder.filter((row) => !stands.has(row))]
}

/**
 * The series' rows that started before the window and still hold its first
 * local day (#291) or, all-day, are still under way when it opens (#301).
 *
 * An all-day occurrence saved in another zone can start before the series'
 * local midnight and still be under way when the window opens (#301): it
 * is read too, and holds its own span rather than a local day. The all-day
 * arm has no lower bound on `startAt`: an event's length is not capped, so
 * any bound would drop a span still under way and change which slots it holds.
 *
 * A session moved off that first day to an earlier one is read too: it is that
 * day's session still.
 */
async function readStartedRows(
  series: PlannedSeries,
  window: GenerationWindow,
): Promise<StartedRows> {
  const dayStart = localDayStart(series.timeZone, window.from)
  const rows = await db
    .select({
      id: events.id,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      seriesId: events.seriesId,
      seriesSlot: events.seriesSlot,
      movedFromAt: events.movedFromAt,
    })
    .from(events)
    .where(
      and(
        eq(events.userId, series.userId),
        inArray(events.seriesId, seriesFamilyOf([series.id], series.userId)),
        lt(events.startAt, window.from),
        or(
          gte(events.startAt, dayStart),
          and(gte(events.movedFromAt, dayStart), lt(events.movedFromAt, window.from)),
          and(eq(events.allDay, true), gte(events.endAt, window.from)),
        ),
      ),
    )
  return { dayStart, rows }
}

/**
 * One series' plan from its rows already read: `existingRows`, its rows in
 * the window, and `started`, its rows from before the window when the caller
 * asked for `skipStartedDay`. No read and no write: the sweep reads every
 * series' rows at once and plans each from its own (cybond-specs#53). `shared`
 * is what the series' stored rows share, which a settled date is measured by.
 */
function planFromRows(
  series: PlannedSeries,
  window: GenerationWindow,
  options: GenerationOptions,
  existingRows: readonly WindowRow[],
  started: StartedRows | undefined,
  shared: readonly SharedSession[] = [],
): GenerationPlan {
  const replacing = options.replacing
  const existingStartAtMs = new Set<number>(options.skipStartAtMs)
  for (const ms of replacing?.keptStartAtMs ?? []) existingStartAtMs.add(ms)
  // An all-day row with no span to hold takes its whole local day; a timed one
  // of a rebuild is paired with the day's times below.
  const keptStartAts: Date[] = []
  const sessions: StoredSession[] = []
  /** The series' own sessions of the times this rebuild leaves alone (`onlySlots`). */
  const outsideSessions: StoredSession[] = []
  const blockedStarts: number[] = []
  const keptSlotStarts: KeptSlotStart[] = [...(options.keptSlotStarts ?? [])]
  const zone = series.timeZone ?? DEFAULT_TIME_ZONE
  const rebuilds =
    replacing !== undefined || started !== undefined || options.skipFixedDays === true
  const ownNumbers = new Set([BASE_SLOT, ...series.slots.map(({ slot }) => slot)])
  /** Adds a timed row to pair; one of a time this rebuild leaves alone, or the moved row, is not. */
  const addSession = (
    row: StartedRow,
    startAt: Date,
    {
      deletable,
      holdsTime,
      fixed,
      cameFrom,
    }: Pick<StoredSession, 'deletable' | 'holdsTime' | 'fixed' | 'cameFrom'>,
  ): void => {
    // A row of a merged series is numbered in its own: it stands for the nearest time.
    const own = row.seriesId === series.id
    const slot = own ? row.seriesSlot : nearestSlot(series, zone, startAt)
    const outside =
      options.onlySlots !== undefined && ownNumbers.has(slot) && !options.onlySlots.includes(slot)
    const moved = row.id !== undefined && row.id === replacing?.movedId
    const [day] = localDayKeys(zone, [startAt.getTime()])
    const session: StoredSession = {
      id: row.id ?? '',
      startAtMs: startAt.getTime(),
      slot,
      day: day!,
      deletable,
      holdsTime: holdsTime || (own && severalTimes),
      fixed,
      cameFrom,
    }
    if (outside && own) outsideSessions.push(session)
    else if (!outside && (!moved || holdsTime)) sessions.push(session)
    else if (!deletable) blockedStarts.push(session.startAtMs)
  }
  const severalTimes =
    series.slots.length > 0 ||
    [...existingRows, ...(started?.rows ?? [])].some(
      (row) => row.seriesId === series.id && row.seriesSlot !== BASE_SLOT,
    )
  /** Where a moved row came from, while the rule still plans that day. */
  const plannedOrigin = ({ movedFromAt }: StartedRow): Date | undefined =>
    movedFromAt != null && plansDayOf(series, movedFromAt) ? movedFromAt : undefined
  /** Adds a moved row that stays as the session of the day it came from, and of no other. */
  const holdOrigin = (row: StartedRow, origin: Date): void => {
    addSession(row, origin, { deletable: false, holdsTime: true, fixed: false, cameFrom: true })
  }
  const beside = new Map<number, SharedParts[]>()
  /** Notes what a moved row that stays shares, for a new session made at its start. */
  const standsAt = (startAt: Date, row: WindowRow): void => {
    if (row.id !== undefined && row.id === replacing?.movedId) return
    const { visibility, locationVisible, descriptionVisible } = row
    const details = storedBlockShares(row.details)
    const shares = { visibility, locationVisible, descriptionVisible, details }
    beside.set(startAt.getTime(), [...(beside.get(startAt.getTime()) ?? []), shares])
  }
  /** The same where no pairing is made: that day gets no second session of the row's time. */
  const keepOriginSlot = (row: StartedRow, origin: Date): void => {
    keptSlotStarts.push({
      startAt: origin,
      slot: row.seriesId === series.id ? row.seriesSlot : null,
    })
  }
  const keptAllDaySpans: KeptSpan[] = [...(options.keptAllDaySpans ?? [])]
  for (const row of existingRows) {
    if (row.startAt === null || (row.id !== undefined && options.leftOut?.has(row.id))) continue
    const moved = row.movedFromAt != null
    const origin = plannedOrigin(row)
    // Read only for the day it came from: it stands outside the window.
    const elsewhere = row.startAt < window.from || row.startAt >= window.to
    if (elsewhere && origin === undefined) continue
    const done = row.checkedIn === true || row.status === 'completed'
    if (
      replacing !== undefined &&
      row.startAt > replacing.after &&
      !(replacing.keepFixed && row.fixed)
    ) {
      // Kept for its check-in (#771) or its completion (#797) alone: its
      // instant, never its day. Read before the caller's batch: a check-in or
      // completion saved in between is kept by the DELETE but not deduplicated
      // here, and one removed in between leaves the slot empty, as a row fixed
      // or un-fixed in that window does.
      const stays = done || replacing.keptStartAtMs?.has(row.startAt.getTime()) === true
      if (moved && stays) standsAt(row.startAt, row)
      if (row.allDay) {
        if (stays && !(done && moved)) existingStartAtMs.add(row.startAt.getTime())
        if (done && origin !== undefined) keepOriginSlot(row, origin)
      } else if (done && moved) {
        if (origin !== undefined) holdOrigin(row, origin)
      } else if (elsewhere) {
        // The caller's DELETE removes it, so the day it came from is free.
        continue
      } else if (stays || row.seriesId === series.id) {
        addSession(row, row.startAt, { deletable: !stays, holdsTime: false, fixed: false })
      }
      continue
    }
    // One begun, completed or checked in is no reason to refuse the save.
    const fixed =
      row.fixed && replacing?.keepFixed === true && row.startAt > replacing.after && !done
    if (moved && !fixed) standsAt(row.startAt, row)
    if (rebuilds && !row.allDay) {
      const holdsTime = options.skipFixedDays === true && row.fixed
      if (!fixed && moved) {
        if (origin !== undefined) holdOrigin(row, origin)
      } else if (!elsewhere) addSession(row, row.startAt, { deletable: false, holdsTime, fixed })
      continue
    }
    if (!fixed && origin !== undefined) keepOriginSlot(row, origin)
    // Moved, it holds the instant it stands on only while it is Fixed and still to come.
    if (elsewhere || (moved && (done || !row.fixed))) continue
    existingStartAtMs.add(row.startAt.getTime())
    if (options.skipFixedDays !== true || !row.fixed) continue
    if (row.allDay && row.endAt !== null) {
      keptAllDaySpans.push({ startAt: row.startAt, endAt: row.endAt })
    } else {
      keptStartAts.push(row.startAt)
    }
  }
  if (started !== undefined) {
    // How all-day rows are held here (#373): a row that started on the window's
    // first local day holds that day (`keptStartAts`), as a timed one is paired
    // with a time of it. A row that started before that day holds its whole stored span
    // (`keptAllDaySpans`), by instants, never by day.
    const { dayStart } = started
    for (const row of started.rows) {
      if (row.startAt === null) continue
      if (row.movedFromAt != null) {
        const origin = plannedOrigin(row)
        // One moved from a start in the window is among the rows above.
        if (origin !== undefined && (origin < window.from || origin >= window.to)) {
          holdOrigin(row, origin)
        }
        continue
      }
      if (row.startAt.getTime() < dayStart.getTime() && row.endAt !== null) {
        keptAllDaySpans.push({ startAt: row.startAt, endAt: row.endAt })
      } else if (row.allDay) {
        keptStartAts.push(row.startAt)
      } else {
        addSession(row, row.startAt, { deletable: false, holdsTime: true, fixed: false })
      }
    }
  }

  // The stored list is parsed once per series, not per seed: an invalid or
  // pre-migration value stamps [] and is reported once.
  // Each variant's own list the same way, once per variant (cybond-specs#46);
  // a variant without one takes the series' list.
  // No mark goes along: a new session is nobody's own edit yet.
  const details = dropMarks(parseStoredDetails(series.details, 'series'))
  const dayVariants = series.dayVariants.map((variant) =>
    variant.details === undefined
      ? variant
      : { ...variant, details: dropMarks(parseStoredDetails(variant.details, 'series')) },
  )
  // One that stays at a start planned here is paired with it, whatever its time.
  const inScopeStarts = new Set(sessions.map(({ startAtMs }) => startAtMs))
  const staying: StoredSession[] = []
  for (const session of outsideSessions) {
    if (session.deletable) continue
    if (inScopeStarts.has(session.startAtMs)) blockedStarts.push(session.startAtMs)
    else staying.push(session)
  }
  // A session paired at its start holds it itself, linked or not.
  for (const { startAtMs } of [...sessions, ...staying]) {
    if (options.skipStartAtMs?.has(startAtMs) !== true) existingStartAtMs.delete(startAtMs)
  }
  for (const startAtMs of blockedStarts) existingStartAtMs.add(startAtMs)
  // An imported day the person deleted stays empty, whoever plans it. Never one a
  // session of it still stands on: that session keeps its place.
  const standing = existingRows.filter((row) => row.seriesId === series.id)
  const leftOut = (startAt: Date): boolean =>
    isSkippedDay(series, startAt) &&
    !standing.some(
      (row) =>
        row.startAt?.getTime() === startAt.getTime() ||
        row.importDay === importStamp(series, startAt).importDay,
    )
  const seedsIn = (
    within: GenerationWindow,
    generatedThrough: Date | null,
    onlySlots = options.onlySlots,
  ) =>
    generateSeriesSeeds({
      series: { ...series, details, dayVariants, generatedThrough },
      window: within,
      existingStartAtMs,
      keptStartAts,
      keptSlotStarts,
      keptAllDaySpans,
      skipLocalDays: options.skipLocalDays,
      onlyWeekday: options.onlyWeekday,
      onlySlots,
    }).filter(({ startAt }) => !leftOut(startAt))
  const upcoming = seedsIn(window, series.generatedThrough)
  const begun =
    started === undefined ? [] : seedsIn({ from: started.dayStart, to: window.from }, null)
  const timeOf =
    (past: boolean) =>
    (seed: (typeof upcoming)[number]): PlannedTime => ({
      startAtMs: seed.startAt.getTime(),
      slot: seed.seriesSlot,
      day: [...localDayKeys(zone, [seed.startAt.getTime()])][0]!,
      past,
    })
  const planned = [...begun.map(timeOf(true)), ...upcoming.map(timeOf(false))]
  const plannedStarts = new Set(planned.map(({ startAtMs }) => startAtMs))
  const taking = staying.filter(({ startAtMs }) => plannedStarts.has(startAtMs))
  // The time such a session leaves is made on that day, unless it has another there.
  // It is paired with the rest, so one that stays can be its session.
  const freed = taking.flatMap(({ slot, day }) =>
    outsideSessions.some((one) => one.slot === slot && one.day === day && !taking.includes(one))
      ? []
      : seedsIn(window, series.generatedThrough, [slot]).filter(
          (seed) =>
            timeOf(false)(seed).day === day &&
            !sessions.some((one) => !one.deletable && one.startAtMs === seed.startAt.getTime()),
        ),
  )
  const times = [...planned, ...freed.map(timeOf(false))]
  const pairing = pairSessions(times, [...sessions, ...taking], severalTimes)
  // A time whose session stays gets no second row.
  const seeds = [...upcoming, ...freed].filter(
    ({ startAt }) => pairing.byStart.get(startAt.getTime())?.deletable !== false,
  )
  const ownIds = new Set(
    [...existingRows, ...(started?.rows ?? [])].flatMap((row) =>
      row.seriesId === series.id ? [row.id] : [],
    ),
  )

  const unheld = seeds.map((seed): EventInsert => ({
    userId: series.userId,
    seriesId: series.id,
    seriesSlot: seed.seriesSlot,
    title: seed.title,
    description: seed.description,
    location: seed.location,
    color: seed.color,
    visibility: seed.visibility,
    locationVisible: seed.locationVisible,
    descriptionVisible: seed.descriptionVisible,
    tracked: seed.tracked,
    weeklyTarget: seed.weeklyTarget,
    fixed: seed.fixed,
    remindMinutesBefore: seed.remindMinutesBefore,
    details: seed.details,
    startAt: seed.startAt,
    endAt: seed.endAt,
    status: 'pending' as const,
    sharingByHand: false,
    // `heldBeside` says where a moved session stands.
    madeBesideMoved: false,
    // Null included: an insert reads its columns off the first row.
    ...importStamp(series, seed.startAt),
  }))
  const held = applyChoices({
    rule: series,
    choices: options.sharingChoices === 'afterwards' ? [] : options.sharingChoices,
    rows: unheld,
    stored: shared,
  })
  return {
    ...(rebuilds && {
      pairing,
      renumbered: times.flatMap(({ startAtMs, slot }) => {
        const session = pairing.byStart.get(startAtMs)
        return session !== undefined &&
          !session.deletable &&
          session.slot !== slot &&
          ownIds.has(session.id)
          ? [{ id: session.id, slot }]
          : []
      }),
    }),
    rows: heldBeside(held.rows, beside),
    beside,
    ...(held.heldDates.size > 0 && { heldDates: held.heldDates }),
    generatedThrough: nextGeneratedThrough(window, series.until, series.generatedThrough),
  }
}

/**
 * Every one of `userId`'s series' rows in the window, in one read, by series
 * (cybond-specs#53): each series plans from its own, as its own read would
 * have returned them. A row of a series merged into another goes to the
 * series it was merged up into (`rootOf`, cybond-specs#57), as the family
 * read of `planSeriesGeneration` returns it; a merged-away series has ended,
 * so it plans nothing either way.
 */
async function seriesWindowRows(
  userId: string,
  window: GenerationWindow,
  rootOf: ReadonlyMap<string, string>,
): Promise<Map<string, WindowRow[]>> {
  const rows = await db
    .select(windowColumns())
    .from(events)
    .where(and(eq(events.userId, userId), inWindow(window), isNotNull(events.seriesId)))
  const bySeries = new Map<string, WindowRow[]>()
  for (const row of rows) {
    if (row.seriesId === null) continue
    const planner = rootOf.get(row.seriesId) ?? row.seriesId
    const own = bySeries.get(planner)
    if (own === undefined) bySeries.set(planner, [row])
    else own.push(row)
  }
  return bySeries
}

/** The plan inserts no row, settles no date and leaves the mark where the row read has it (#442). */
function changesNothing(series: SeriesRow, plan: GenerationPlan): boolean {
  return (
    plan.rows.length === 0 &&
    plan.heldDates === undefined &&
    plan.generatedThrough.getTime() === series.generatedThrough?.getTime()
  )
}

interface PlanningReads {
  readonly options: GenerationOptions
  readonly stored: readonly WindowRow[]
  readonly shared: readonly SharedSession[]
}

/**
 * What each of `series`, all of `userId`'s, is planned from in `window` with no
 * rebuild: its stored rows, the slots Google does not hold and its sharing
 * choices. One read of each kind for all of them. `following` names the series a
 * merge took off the import that followed Google before it (cybond-specs#90):
 * the days Google does not hold count for them as if they still did.
 */
export async function planningReads(
  userId: string,
  series: readonly SeriesRow[],
  window: GenerationWindow,
  now: Date,
  following?: ReadonlySet<string>,
): Promise<(one: SeriesRow) => PlanningReads> {
  const fixedRows = importedFixedRows(userId)
  const [windowRows, skipSlots, kept, spans, choices] = await Promise.all([
    seriesWindowRows(userId, window, mergeRoots(series)),
    importedSkipSlots(userId, fixedRows, following),
    keptInstanceStarts(userId),
    importedAllDaySpans(fixedRows),
    sharingChoicesOf(userId, series, now),
  ])
  const shared = await storedSessionsOf(
    userId,
    series.filter(({ id }) => choices.has(id)),
    now,
  )
  return (one) => {
    const slots = skipSlots.get(one.id)
    const keptStarts = kept.get(one.id)
    const sharingChoices = choices.get(one.id) ?? []
    return {
      options: {
        sharingChoices,
        skipStartAtMs: keptStarts ? new Set([...(slots ?? []), ...keptStarts]) : slots,
        skipLocalDays: skippedDays(one.timeZone, slots),
        keptAllDaySpans: spans.get(one.id),
      },
      stored: windowRows.get(one.id) ?? [],
      shared: countedSessions(one, sharingChoices, shared.get(one.id) ?? []),
    }
  }
}

/** How often Restore plans a series again that changed under it. */
const RESTORE_TRIES = 3
/** A window is exclusive at its end; the mark is inclusive. */
const INCLUSIVE_END_MS = 1

/**
 * Restore's own part (cybond-specs#91): empties the list of deleted imported days of `userId`'s
 * series `ids`, and makes the missing sessions of those days, up to the series' mark: the sweep
 * makes the later ones once the list is empty. It makes them whether or not Google still writes
 * the series: an unlinked one generates on its own rule, which may have ended since. It plans as
 * the sweep does, and holds the days a rebuild holds too: a Fixed session's, and today's once a
 * session of it began. A series that changed in between is planned again. Throws when one keeps
 * changing: its list then stays, and Restore can run again.
 */
export async function restoreDeletedDays(
  userId: string,
  ids: ReadonlySet<string>,
  now: Date,
): Promise<void> {
  const left = new Set(ids)
  for (let tries = 0; tries < RESTORE_TRIES; tries++) {
    const rows = await db.select().from(eventSeries).where(eq(eventSeries.userId, userId))
    const listed = rows.filter(({ id, importSkips }) => left.has(id) && importSkips !== null)
    if (listed.length === 0) return
    const marks = listed.map(({ generatedThrough }) => Number(generatedThrough))
    const reach = { from: now, to: new Date(Math.max(...marks) + INCLUSIVE_END_MS) }
    const readOf = await planningReads(userId, rows, reach, now)
    for (const series of listed) {
      const { generatedThrough } = series
      const plan = { rows: await deletedRows(series, readOf(series), now), generatedThrough }
      if (await writeRestored({ series, plan })) left.delete(series.id)
    }
    if (listed.every(({ id }) => !left.has(id))) return
  }
  throw new Error('A series kept changing while its deleted days were restored')
}

/** The sessions `series` has no more on the days in its list, from `now` to its mark. */
async function deletedRows(
  series: SeriesRow,
  { options, stored, shared }: PlanningReads,
  now: Date,
): Promise<EventInsert[]> {
  const window = {
    from: ruleEditWindow(now, series).from,
    to: new Date(Number(series.generatedThrough) + INCLUSIVE_END_MS),
  }
  const { rows } = planFromRows(
    { ...series, importSkips: null, generatedThrough: null },
    window,
    { ...options, skipFixedDays: true, skipStartedDay: true },
    stored,
    await readStartedRows(series, window),
    shared,
  )
  return rows.filter(({ startAt }) => isSkippedDay(series, startAt!))
}

/**
 * Bulk sliding-window sweep: regenerates every one of `userId`'s series.
 * `userId` is passed explicitly (no auth here) — this module is import-only,
 * never a server action; `safeGenerateEvents`
 * (`src/server/actions/event-generation.ts`) resolves the session and is the
 * only client-reachable caller.
 *
 * Each series is written by ONE statement conditional on the row read here
 * (`writeGuardedGenerations`, #386). A rule edit that lands after this read
 * replaces the rule, the mark and the future occurrences in its own batch; an
 * unconditional write planned from the old row would then put old-rule
 * occurrences beside the new ones. A series that changed gets nothing from
 * this sweep, mark included, and the next sweep reads it afresh. The same
 * condition stops two sweeps that read the same row from both inserting.
 *
 * An imported series skips Google's slots by instant and by local day
 * (`skippedDays`, #569), as a rule edit does: an edit that moved the series'
 * time leaves Google's slots at the old one, so a sweep that later reaches a
 * skipped day past the edit's mark leaves it empty at the new time. It also
 * skips, by instant only, where the off-rule rows a fallback master's adoption
 * kept stand (`keptInstanceStarts`, #904): outside the series, they would
 * otherwise get a twin once the sweep reaches them.
 *
 * A series the sweep would not change (no row due, mark where it was) is not
 * written at all (#442), so its `updated_at` is left alone: an elapsed
 * bounded series or one generated ahead of the window. With nothing to
 * insert there is nothing for the guard to keep out.
 *
 * The sweep's statement count does not grow with its series
 * (cybond-specs#53): one read of the series, one of all their rows in the
 * window (after the series read, so an edit in between stamps the row the
 * guard compares), one of all their sharing choices, and one guarded statement
 * of each kind for all of them. Only with a choice to apply does it also read
 * what the stored rows of those series share.
 *
 * `beforeInsert` runs once before the write, and only when there are
 * occurrences to add: a page read starts this sweep with no rate limiter in
 * front, so its caller notes the activity here (src/lib/reminder-activity.ts).
 */
export async function generateEvents(
  userId: string,
  beforeInsert?: () => Promise<void>,
): Promise<number> {
  const now = new Date()
  const window = resolveGenerationWindow(now)
  const rows = await db.select().from(eventSeries).where(eq(eventSeries.userId, userId))
  const readOf = await planningReads(userId, rows, window, now)

  const writes: GuardedWrite[] = []
  for (const series of rows) {
    const { options, stored, shared } = readOf(series)
    const plan = planFromRows(series, window, options, stored, undefined, shared)
    if (changesNothing(series, plan)) continue
    writes.push({ series, plan })
  }

  if (writes.some(({ plan }) => plan.rows.length > 0)) await beforeInsert?.()
  const results = await writeGuardedGenerations(writes)
  let total = 0
  results.forEach((written, index) => {
    if (!written.claimed && !written.failed) {
      logger.info(
        { userId, seriesId: writes[index]!.series.id },
        'Series generation skipped: the series changed since the sweep read it',
      )
    }
    total += written.inserted
  })

  logger.info({ userId, series: rows.length, generated: total }, 'Events generation swept')
  return total
}
