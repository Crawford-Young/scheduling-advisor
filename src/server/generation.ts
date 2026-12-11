// Plain module — deliberately NO 'use server' directive. Every export from a
// 'use server' file is a client-callable POST endpoint; `generateEvents`
// takes a caller-supplied `userId`, and `generateEventsForSeries` and
// `planSeriesGeneration` trust a caller-supplied series row (no ownership
// predicate on the mark UPDATE; rows stamp `userId` straight from the row) —
// any of them reached as an endpoint is arbitrary cross-user event injection. Import-only surface:
// only `src/server/actions/event-generation.ts`'s zero-arg, auth-derived
// `safeGenerateEvents()`, the series CRUD actions (`src/server/actions/series.ts`,
// A4) and the Google import sync (plain, server-only, src/server/google-import)
// may call in. The sweep's own write lives in `src/server/guarded-generation.ts`,
// plain and import-only for the same reason.
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { and, eq, gte, lt, or } from 'drizzle-orm'
import { logger } from '@/lib/logger'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import { importedSkipSlots } from '@/server/google-import/skip-slots'
import { writeGuardedGeneration } from '@/server/guarded-generation'
import { SERIES_STAMP } from '@/server/series-stamp'
import {
  generateSeriesSeeds,
  localDayStart,
  nextGeneratedThrough,
  resolveGenerationWindow,
  skippedDays,
  type GenerationWindow,
  type KeptSpan,
} from '@/lib/series-generation'

type SeriesRow = (typeof eventSeries)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']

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
   * the sweep, where a fixed occurrence holds only its own instant.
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
   * itself), so it neither dedupes its slot nor holds its day.
   *
   * `keptStartAtMs` (#416): the instants, as epoch milliseconds, of the rows
   * that DELETE keeps for a reason the read here cannot see. A rule edit keeps
   * every event a Google link points at (`linkedStartsAfter`,
   * src/server/google-import/skip-slots.ts), and so does a sync's series clear
   * (`keptStartAtMs` in src/server/google-import/plan.ts, #475). Each still takes its own instant,
   * so no new occurrence lands on it, and holds no day.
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
   * `google_event_links` by `importedSkipSlots` for the sweep, and by the sync.
   */
  readonly skipStartAtMs?: ReadonlySet<number>
  /**
   * An imported series' skipped slots by local day (#518): the days, as
   * `localDayKeys` keys (`skippedDays`), of the slots Google does not hold. A
   * slot on one gets no occurrence whatever its time, so a new time never
   * fills a day Google skips, nor stands beside an override on its original
   * day. A rule edit's rebuild and the sweep pass both (#569); the sync, which
   * writes the series from Google, passes `skipStartAtMs` alone.
   */
  readonly skipLocalDays?: ReadonlySet<string>
}

/**
 * Generates and persists a single series' due events for the sliding 8-week
 * window anchored at `now`, then advances its high-water mark
 * (`generatedThrough`) via `nextGeneratedThrough` — even when zero seeds are
 * due, so a fully-elapsed or between-occurrence series' mark still tracks
 * forward (or pins at `until`) and a repeat sweep at the same instant is
 * idempotent. Called by the series creates (immediate, single series —
 * `src/server/core/series.ts`), on a row no one else can have edited yet. Its
 * INSERT and its id-only mark UPDATE are unconditional, so it must NOT run on
 * a row read earlier that an edit could have changed since: the bulk sweep
 * below plans with the same reads and writes through `writeGuardedGeneration`
 * instead (#386).
 *
 * Dedupe guard: an existing PENDING event within the window counts as
 * "already generated" when it carries this series' `seriesId`. (The old
 * 0021-transition `activityId` arm went with the column in migration 0028:
 * rows from the retired activity-schedule sweep all lie months in the past,
 * outside any window this sweep generates into.)
 *
 * `window` overrides the sliding window: `createDaySeries` passes the dragged
 * span itself (cybond-specs#26), so dragged days already behind `now`, or
 * past the 8-week horizon, still generate. The mark never moves backwards.
 *
 * `options.skipFixedDays` and `options.skipStartedDay` are the rule edit's (see
 * `GenerationOptions`).
 */
export async function generateEventsForSeries(
  series: SeriesRow,
  now: Date,
  window: GenerationWindow = resolveGenerationWindow(now),
  options: GenerationOptions = {},
): Promise<number> {
  const plan = await planSeriesGeneration(series, now, window, options)

  if (plan.rows.length > 0) await db.insert(events).values(plan.rows)

  await db
    .update(eventSeries)
    .set({ generatedThrough: plan.generatedThrough, updatedAt: SERIES_STAMP })
    .where(eq(eventSeries.id, series.id))

  return plan.rows.length
}

/**
 * What `generateEventsForSeries` would write, read but not written: the rows
 * to insert and the mark to store. A rule edit (src/server/core/series.ts)
 * sends both in one batch with its own series UPDATE and DELETE (#295).
 */
export async function planSeriesGeneration(
  // The stamps are never read: the import plans a new series without them (#545).
  series: Omit<SeriesRow, 'createdAt' | 'updatedAt'>,
  now: Date,
  window: GenerationWindow = resolveGenerationWindow(now),
  options: GenerationOptions = {},
): Promise<GenerationPlan> {
  const existingRows = await db
    .select({
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
    })
    .from(events)
    .where(
      and(
        eq(events.userId, series.userId),
        eq(events.status, 'pending'),
        gte(events.startAt, window.from),
        lt(events.startAt, window.to),
        eq(events.seriesId, series.id),
      ),
    )
  const replacing = options.replacing
  const existingStartAtMs = new Set<number>(options.skipStartAtMs)
  for (const ms of replacing?.keptStartAtMs ?? []) existingStartAtMs.add(ms)
  const keptStartAts: Date[] = []
  const keptAllDaySpans: KeptSpan[] = []
  for (const row of existingRows) {
    if (row.startAt === null) continue
    if (
      replacing !== undefined &&
      row.startAt > replacing.after &&
      !(replacing.keepFixed && row.fixed)
    ) {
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
  if (options.skipStartedDay === true) {
    // An all-day occurrence saved in another zone can start before the series'
    // local midnight and still be under way when the window opens (#301): it
    // is read too, and holds its own span rather than a local day.
    const dayStart = localDayStart(series.timeZone, window.from)
    const startedRows = await db
      .select({ startAt: events.startAt, endAt: events.endAt })
      .from(events)
      .where(
        and(
          eq(events.userId, series.userId),
          eq(events.seriesId, series.id),
          lt(events.startAt, window.from),
          or(
            gte(events.startAt, dayStart),
            and(eq(events.allDay, true), gte(events.endAt, window.from)),
          ),
        ),
      )
    for (const row of startedRows) {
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
  const details = parseStoredDetails(series.details, 'series')
  const seeds = generateSeriesSeeds({
    series: { ...series, details },
    window,
    existingStartAtMs,
    keptStartAts,
    keptAllDaySpans,
    skipLocalDays: options.skipLocalDays,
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
 * (`writeGuardedGeneration`, #386). A rule edit that lands after this read
 * replaces the rule, the mark and the future occurrences in its own batch; an
 * unconditional write planned from the old row would then put old-rule
 * occurrences beside the new ones. A series that changed gets nothing from
 * this sweep, mark included, and the next sweep reads it afresh. The same
 * condition stops two sweeps that read the same row from both inserting.
 *
 * An imported series skips Google's slots by instant and by local day
 * (`skippedDays`, #569), as a rule edit does: an edit that moved the series'
 * time leaves Google's slots at the old one, so a sweep that later reaches a
 * skipped day past the edit's mark leaves it empty at the new time.
 *
 * A series the sweep would not change (no row due, mark where it was) is not
 * written at all (#442), so its `updated_at` is left alone: an elapsed
 * bounded series or one generated ahead of the window. With nothing to
 * insert there is nothing for the guard to keep out.
 */
export async function generateEvents(userId: string): Promise<number> {
  const now = new Date()
  const window = resolveGenerationWindow(now)
  const rows = await db.select().from(eventSeries).where(eq(eventSeries.userId, userId))
  const skipSlots = await importedSkipSlots(userId)

  let total = 0
  for (const series of rows) {
    const slots = skipSlots.get(series.id)
    const plan = await planSeriesGeneration(series, now, window, {
      skipStartAtMs: slots,
      skipLocalDays: skippedDays(series.timeZone, slots),
    })
    if (changesNothing(series, plan)) continue
    const written = await writeGuardedGeneration(series, plan)
    if (!written.claimed) {
      logger.info(
        { userId, seriesId: series.id },
        'Series generation skipped: the series changed since the sweep read it',
      )
    }
    total += written.inserted
  }

  logger.info({ userId, series: rows.length, generated: total }, 'Events generation swept')
  return total
}
