// Plain module — deliberately NO 'use server' directive. Every export from a
// 'use server' file is a client-callable POST endpoint; `generateEvents`
// takes a caller-supplied `userId`, and `planSeriesGeneration` trusts a
// caller-supplied series row (its rows stamp `userId` straight from the row) —
// either reached as an endpoint is arbitrary cross-user event injection. Import-only surface:
// only `src/server/actions/event-generation.ts`'s zero-arg, auth-derived
// `safeGenerateEvents()`, the series create and rule edit (plain, server-only,
// `src/server/core/series.ts`), the event deletes (`src/server/freed-days.ts`,
// `refillHeldDays`) and the Google import sync (plain, server-only,
// src/server/google-import) may call in. The sweep's own write lives in `src/server/guarded-generation.ts`,
// plain and import-only for the same reason.
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { and, eq, gte, inArray, isNotNull, lt, or, sql } from 'drizzle-orm'
import { dropMarks } from '@/lib/edited-marks'
import { logger } from '@/lib/logger'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import { mergeRoots } from '@/lib/series-merge'
import { hasCheckIn } from '@/server/check-in-kept'
import {
  importedAllDaySpans,
  importedFixedRows,
  importedSkipSlots,
  keptInstanceStarts,
} from '@/server/google-import/skip-slots'
import { writeGuardedGenerations, type GuardedWrite } from '@/server/guarded-generation'
import { outerSeriesFamily, seriesFamilyOf } from '@/server/queries/series-family'
import {
  generateSeriesSeeds,
  localDayStart,
  nextLocalDayStart,
  nextGeneratedThrough,
  resolveGenerationWindow,
  ruleEditWindow,
  skippedDays,
  type GenerationWindow,
  type KeptSpan,
} from '@/lib/series-generation'

type SeriesRow = (typeof eventSeries)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
/**
 * The series a plan is worked out for. The stamps are never read: the import
 * plans a new series without them (#545).
 */
type PlannedSeries = Omit<SeriesRow, 'createdAt' | 'updatedAt'>

/** One of the series' rows in the window, as the plan dedupes against it. */
interface WindowRow {
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly fixed: boolean
  readonly status: (typeof events)['$inferSelect']['status']
  /** The `hasCheckIn` column: `true` when a check-in names the row, as the driver reads it. */
  readonly checkedIn: unknown
}

/** The rows that started before the window, and the window's first local day (#291, #301). */
interface StartedRows {
  readonly dayStart: Date
  readonly rows: readonly Pick<WindowRow, 'startAt' | 'endAt' | 'allDay'>[]
}

/** The columns a window row is read with. */
function windowColumns() {
  return {
    startAt: events.startAt,
    endAt: events.endAt,
    allDay: events.allDay,
    fixed: events.fixed,
    status: events.status,
    checkedIn: hasCheckIn(),
  }
}

/** The rows a generation inserts and the mark it leaves, worked out before any write. */
export interface GenerationPlan {
  readonly rows: EventInsert[]
  readonly generatedThrough: Date
}

export interface GenerationOptions {
  /**
   * A rule edit's rebuild (#285): a local day that still holds a FIXED pending
   * occurrence of the series gets no new one, whatever the new time. An all-day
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
   * beside it. Any status counts: a series holds one occurrence a day, done or
   * not. An all-day one that began before that day and is still under way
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
   * fixed, holds no day, as a kept linked row does.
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
 * its slot no twin. The same family is read for `skipStartedDay`. (The old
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
  options: GenerationOptions = {},
): Promise<GenerationPlan> {
  const existingRows = await db
    .select(windowColumns())
    .from(events)
    .where(
      and(
        eq(events.userId, series.userId),
        gte(events.startAt, window.from),
        lt(events.startAt, window.to),
        inArray(events.seriesId, seriesFamilyOf([series.id], series.userId)),
      ),
    )
  const started =
    options.skipStartedDay === true ? await readStartedRows(series, window) : undefined
  return planFromRows(series, window, options, existingRows, started)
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
 * `before` reads on past the window's opening: `refillHeldDays` lets every row
 * on the days it fills hold its day.
 */
async function readStartedRows(
  series: PlannedSeries,
  window: GenerationWindow,
  before: Date = window.from,
): Promise<StartedRows> {
  const dayStart = localDayStart(series.timeZone, window.from)
  const rows = await db
    .select({ startAt: events.startAt, endAt: events.endAt, allDay: events.allDay })
    .from(events)
    .where(
      and(
        eq(events.userId, series.userId),
        inArray(events.seriesId, seriesFamilyOf([series.id], series.userId)),
        lt(events.startAt, before),
        or(
          gte(events.startAt, dayStart),
          and(eq(events.allDay, true), gte(events.endAt, window.from)),
        ),
      ),
    )
  return { dayStart, rows }
}

/**
 * What `readStartedRows` would answer for one window, out of a read over
 * several: `rows` is that of the earliest opening to the latest `before`.
 */
function startedRowsOf(
  series: PlannedSeries,
  { rows }: StartedRows,
  window: GenerationWindow,
  before: Date,
): StartedRows {
  const dayStart = localDayStart(series.timeZone, window.from)
  const holds = ({ startAt, endAt, allDay }: StartedRows['rows'][number]): boolean =>
    startAt !== null &&
    startAt < before &&
    (startAt >= dayStart || (allDay && endAt !== null && endAt >= window.from))
  return { dayStart, rows: rows.filter(holds) }
}

/**
 * One series' plan from its rows already read: `existingRows`, its rows in
 * the window, and `started`, its rows from before the window when the caller
 * asked for `skipStartedDay`. No read and no write: the sweep reads every
 * series' rows at once and plans each from its own (cybond-specs#53).
 */
function planFromRows(
  series: PlannedSeries,
  window: GenerationWindow,
  options: GenerationOptions,
  existingRows: readonly WindowRow[],
  started: StartedRows | undefined,
): GenerationPlan {
  const replacing = options.replacing
  const existingStartAtMs = new Set<number>(options.skipStartAtMs)
  for (const ms of replacing?.keptStartAtMs ?? []) existingStartAtMs.add(ms)
  const keptStartAts: Date[] = []
  const keptAllDaySpans: KeptSpan[] = [...(options.keptAllDaySpans ?? [])]
  for (const row of existingRows) {
    if (row.startAt === null) continue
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
      if (row.checkedIn === true || row.status === 'completed') {
        existingStartAtMs.add(row.startAt.getTime())
      }
      continue
    }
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
    // first local day holds only that day (`keptStartAts`), like a timed one. A
    // row that started before that day holds its whole stored span
    // (`keptAllDaySpans`), by instants, never by day.
    const { dayStart } = started
    for (const row of started.rows) {
      if (row.startAt === null) continue
      if (row.startAt.getTime() < dayStart.getTime() && row.endAt !== null) {
        keptAllDaySpans.push({ startAt: row.startAt, endAt: row.endAt })
      } else {
        keptStartAts.push(row.startAt)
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
  const seeds = generateSeriesSeeds({
    series: { ...series, details, dayVariants },
    window,
    existingStartAtMs,
    keptStartAts,
    keptAllDaySpans,
    skipLocalDays: options.skipLocalDays,
    onlyWeekday: options.onlyWeekday,
  })

  return {
    rows: seeds.map((seed) => ({
      userId: series.userId,
      seriesId: series.id,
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
    })),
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
    .select({ seriesId: events.seriesId, ...windowColumns() })
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        gte(events.startAt, window.from),
        lt(events.startAt, window.to),
        isNotNull(events.seriesId),
      ),
    )
  const bySeries = new Map<string, WindowRow[]>()
  for (const { seriesId, ...row } of rows) {
    if (seriesId === null) continue
    const planner = rootOf.get(seriesId) ?? seriesId
    const own = bySeries.get(planner)
    if (own === undefined) bySeries.set(planner, [row])
    else own.push(row)
  }
  return bySeries
}

/**
 * By series, what the imports of `userId` keep out of a plan that has no
 * `replacing`: the sweep's and a refill's.
 */
async function importedHolds(userId: string): Promise<(series: SeriesRow) => GenerationOptions> {
  const fixedRows = importedFixedRows(userId)
  const [skipSlots, kept, spans] = await Promise.all([
    importedSkipSlots(userId, fixedRows),
    keptInstanceStarts(userId),
    importedAllDaySpans(fixedRows),
  ])
  return ({ id, timeZone }) => {
    const slots = skipSlots.get(id)
    const keptStarts = kept.get(id)
    return {
      skipStartAtMs: keptStarts ? new Set([...(slots ?? []), ...keptStarts]) : slots,
      skipLocalDays: skippedDays(timeZone, slots),
      keptAllDaySpans: spans.get(id),
    }
  }
}

/** The plan inserts no row and leaves the mark where the row read has it (#442). */
function changesNothing(series: SeriesRow, plan: GenerationPlan): boolean {
  return (
    plan.rows.length === 0 && plan.generatedThrough.getTime() === series.generatedThrough?.getTime()
  )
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
 * guard compares), and one guarded statement of each kind for all of them.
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
  const [windowRows, holdsOn] = await Promise.all([
    seriesWindowRows(userId, window, mergeRoots(rows)),
    importedHolds(userId),
  ])

  const writes: GuardedWrite[] = []
  for (const series of rows) {
    const own = windowRows.get(series.id) ?? []
    const plan = planFromRows(series, window, holdsOn(series), own, undefined)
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

/** How often a refill is planned, before it gives up on a series other writes keep changing. */
const REFILL_ATTEMPTS = 3

/** A deleted row, as its DELETE answered it (`freedColumns`, src/server/freed-days.ts). */
export interface DeletedRow {
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  /** The imported series it held days of: a timed row its local day, an all-day one its span. */
  readonly held: readonly string[] | null
}

/** The part of a series a deleted row starting at `startAt` held, still ahead and up to its mark. */
function freedWindow(
  series: SeriesRow,
  mark: Date,
  row: DeletedRow,
  startAt: Date,
  now: Date,
): GenerationWindow & { readonly dayEnd: Date } {
  const { timeZone } = series
  const spanEnd = row.allDay ? row.endAt : null
  const dayEnd = nextLocalDayStart(timeZone, spanEnd ?? startAt)
  const opens = spanEnd === null ? localDayStart(timeZone, startAt) : startAt
  const closes = spanEnd === null ? dayEnd.getTime() : spanEnd.getTime() + 1
  return {
    from: new Date(Math.max(ruleEditWindow(now, series).from.getTime(), opens.getTime())),
    to: new Date(Math.min(closes, mark.getTime() + 1)),
    dayEnd,
  }
}

/**
 * One series' refill from the rows as they stand now, null when no day of it is
 * free. `family` is the series and those merged into it, which its occurrences
 * can still stand on (cybond-specs#57). One read of its rows, however many of
 * its days were freed.
 */
async function planRefill(
  { series, family }: { readonly series: SeriesRow; readonly family: readonly string[] },
  holds: GenerationOptions,
  deleted: readonly DeletedRow[],
  now: Date,
): Promise<GuardedWrite | null> {
  const { id, generatedThrough } = series
  if (generatedThrough === null) return null
  const skipStartAtMs = new Set(holds.skipStartAtMs)
  const own = new Set<string | null>(family)
  const windows: ReturnType<typeof freedWindow>[] = []
  for (const row of deleted) {
    if (row.startAt === null) continue
    const heldIt = row.held?.includes(id) === true
    if (heldIt || own.has(row.seriesId)) skipStartAtMs.add(row.startAt.getTime())
    if (!heldIt) continue
    const window = freedWindow(series, generatedThrough, row, row.startAt, now)
    if (window.from < window.to) windows.push(window)
  }
  if (windows.length === 0) return null

  const earliest = new Date(Math.min(...windows.map(({ from }) => from.getTime())))
  const latest = new Date(Math.max(...windows.map(({ dayEnd }) => dayEnd.getTime())))
  const read = await readStartedRows(series, { from: earliest, to: latest }, latest)
  const unmarked = { ...series, generatedThrough: null }
  const plans = windows.map(({ dayEnd, ...window }) => {
    const started = startedRowsOf(series, read, window, dayEnd)
    return planFromRows(unmarked, window, { ...holds, skipStartAtMs }, [], started).rows
  })
  // Two deleted rows can have held the same day: each slot once.
  const rows = new Map(plans.flat().map((row) => [row.startAt?.getTime(), row]))
  return rows.size > 0 ? { series, plan: { rows: [...rows.values()], generatedThrough } } : null
}

/**
 * Puts back the occurrences of `userId`'s imported series that fixed rows an
 * ended copy of their meeting left kept out until one DELETE took them (#1119):
 * the series' marks have passed those days, so no sweep would. `deleted` is
 * every row of that DELETE. Only what is still ahead and up to the mark, which
 * stays where it is. A day anything else holds stays empty: another kept row, a
 * slot Google skips, or any row of the series' own. So does a slot at the very
 * instant of a deleted row that held it, or was the series' own (or that of a
 * series merged into it): that is the occurrence the person deleted.
 *
 * All of a series' days go in its one guarded write. A series another write
 * changed in between (a sweep's mark, a second delete's refill) is read and
 * planned again, with whatever that write added, as no later sweep would.
 */
export async function refillHeldDays(
  userId: string,
  deleted: readonly DeletedRow[],
): Promise<number> {
  let pending = [...new Set(deleted.flatMap((row) => row.held ?? []))]
  let total = 0
  for (let attempt = 0; attempt < REFILL_ATTEMPTS && pending.length > 0; attempt += 1) {
    const now = new Date()
    // The series first, as the sweep: a change after it is one the guard sees.
    const rows = await db
      .select({
        series: eventSeries,
        family: sql<string[]>`array(${outerSeriesFamily(userId)})`,
      })
      .from(eventSeries)
      .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, pending)))
    const holdsOn = await importedHolds(userId)

    const writes: GuardedWrite[] = []
    for (const row of rows) {
      const write = await planRefill(row, holdsOn(row.series), deleted, now)
      if (write !== null) writes.push(write)
    }

    const results = await writeGuardedGenerations(writes)
    total += results.reduce((sum, written) => sum + written.inserted, 0)
    pending = writes.filter((_, i) => !results[i]!.claimed).map(({ series }) => series.id)
  }

  if (pending.length > 0) {
    logger.warn({ userId, seriesIds: pending }, 'Days a deleted event held were not refilled')
  }
  return total
}
