import { and, eq, gt, inArray, or, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, sessionSharingChoices } from '@/db/schema'
import { storedBlockShares } from '@/lib/schemas/detail-blocks'
import {
  contributions,
  levelOf,
  type Contribution,
  type HeldDate,
  type SessionSharingChoice,
  type SharingLevel,
  type StoredSession,
} from '@/lib/session-sharing'

// The stored sharing choices as a run that makes or rebuilds sessions reads
// them, and the dates it settles for them (cybond-specs#64). A PLAIN module,
// never 'use server' and never client-reachable: it takes the caller's `userId`
// as an argument. What a save records is `core/sharing-choices.ts`'s.

type SeriesRow = typeof eventSeries.$inferSelect

const DAY_MS = 86_400_000
/** How far back a choice's own date can still place an upcoming session. */
const REACH_DAYS = 8
/** The same for a monthly or yearly series, whose sessions stand further apart. */
const LONG_REACH_DAYS = 367
/**
 * How far back a held date can still be an upcoming session's: yesterday, and
 * the most two zones can read one date apart.
 */
const HELD_REACH_DAYS = 3

/** A series whose choices are read, with the frequency its sessions are made at. */
export type ChoiceSeries = Pick<SeriesRow, 'id' | 'freq'>

/** A stored choice, and its row's version when it was read. */
export interface ReadSharingChoice extends SessionSharingChoice {
  readonly seriesId: string
  readonly version: string
}

/** The new held dates of each choice that a run settled, by choice id (`applyChoices`). */
export type SettledDates = ReadonlyMap<string, readonly HeldDate[]>

/** A series as its rule and its own sharing are read. */
type SharedSeries = Omit<SeriesRow, 'createdAt' | 'updatedAt'>

/** A stored row of a series, and the event it is. */
export interface StoredSessionRow extends StoredSession {
  readonly eventId: string
}

/** A stored row at what it counts as, and the choices that hold it beside their own session. */
export type CountedSession<Row extends StoredSession> = Row & Partial<Pick<Contribution, 'heldBy'>>

const daysBefore = (now: Date, days: number): Date => new Date(now.getTime() - days * DAY_MS)

/** `condition` on each of `series`, given how far back its frequency reaches. */
function withinReach(
  series: readonly ChoiceSeries[],
  now: Date,
  condition: (ids: string[], from: Date) => SQL | undefined,
): SQL | undefined {
  const isLong = ({ freq }: ChoiceSeries): boolean => freq === 'monthly' || freq === 'yearly'
  const groups = [
    { days: REACH_DAYS, ids: series.filter((one) => !isLong(one)).map(({ id }) => id) },
    { days: LONG_REACH_DAYS, ids: series.filter(isLong).map(({ id }) => id) },
  ]
  return or(
    ...groups.flatMap(({ days, ids }) =>
      ids.length === 0 ? [] : [condition(ids, daysBefore(now, days))],
    ),
  )
}

function bySeries<Row extends { readonly seriesId: string }>(
  rows: readonly Row[],
): ReadonlyMap<string, readonly Row[]> {
  const found = new Map<string, Row[]>()
  for (const row of rows) found.set(row.seriesId, [...(found.get(row.seriesId) ?? []), row])
  return found
}

/**
 * The choices of `userId`'s `series` that can reach a session still to come, by
 * series, in one query. Read it after the series rows: a save that stores a
 * choice stamps its series, so a run that read the series before it writes
 * nothing.
 */
export async function sharingChoicesOf(
  userId: string,
  series: readonly ChoiceSeries[],
  now: Date,
): Promise<ReadonlyMap<string, readonly ReadSharingChoice[]>> {
  if (series.length === 0) return new Map()
  const table = sessionSharingChoices
  const heldFrom = daysBefore(now, HELD_REACH_DAYS).toISOString()
  const holdsUpcoming = sql`exists (select 1 from jsonb_array_elements(${table.heldDates}) as held where (held ->> 'startAt')::timestamptz > ${heldFrom}::timestamptz)`
  const rows = await db
    .select({ choice: table, version: sql<string>`${table}.xmin::text` })
    .from(table)
    .where(
      and(
        eq(table.userId, userId),
        withinReach(series, now, (ids, from) =>
          and(inArray(table.seriesId, ids), or(gt(table.originalStartAt, from), holdsUpcoming)),
        ),
      ),
    )
  return bySeries(rows.map(({ choice, version }) => ({ ...choice, version })))
}

/**
 * What the stored rows of `series` share, by series, each where it was first
 * placed: what a settled date is measured against. Only a run with a choice to
 * apply reads it.
 */
export async function storedSessionsOf(
  userId: string,
  series: readonly ChoiceSeries[],
  now: Date,
): Promise<ReadonlyMap<string, readonly StoredSessionRow[]>> {
  if (series.length === 0) return new Map()
  const rows = await db
    .select({
      eventId: events.id,
      seriesId: sql<string>`${events.seriesId}`,
      startAt: sql<Date>`${events.startAt}`.mapWith(events.startAt),
      movedFromAt: events.movedFromAt,
      linkOriginalStartAt: googleEventLinks.originalStartAt,
      seriesSlot: events.seriesSlot,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: events.details,
    })
    .from(events)
    .leftJoin(
      googleEventLinks,
      and(eq(googleEventLinks.eventId, events.id), eq(googleEventLinks.userId, events.userId)),
    )
    .where(
      and(
        eq(events.userId, userId),
        withinReach(series, now, (ids, from) =>
          and(inArray(events.seriesId, ids), gt(events.startAt, from)),
        ),
      ),
    )
  return bySeries(
    rows.map((row) => ({
      eventId: row.eventId,
      seriesId: row.seriesId,
      originalStartAt: row.linkOriginalStartAt ?? row.movedFromAt ?? row.startAt,
      seriesSlot: row.seriesSlot,
      level: storedLevelOf(row),
    })),
  )
}

/**
 * The stored `rows` of `series`, each at what it counts as: a part a choice made
 * stricter on a session held beside its own counts as it would without it.
 */
export function countedSessions<Row extends StoredSession>(
  series: SharedSeries,
  choices: readonly SessionSharingChoice[],
  rows: readonly Row[],
): readonly CountedSession<Row>[] {
  if (choices.length === 0) return rows
  const seriesLevel = storedLevelOf(series)
  const counted = contributions({ rule: series, choices, rows, seriesLevel })
  return rows.map((row, index) => ({ ...row, ...counted[index]! }))
}

/** What a stored series or event row shares. */
function storedLevelOf(
  row: Pick<SeriesRow, 'visibility' | 'locationVisible' | 'descriptionVisible'> & {
    readonly details: unknown
  },
): SharingLevel {
  return levelOf({ ...row, details: storedBlockShares(row.details) })
}

/** One choice's new held dates, and the version it was read at when the write checks it. */
export interface SettledChoice {
  readonly id: string
  readonly seriesId: string
  readonly heldDates: readonly HeldDate[]
  readonly version?: string
}

/** Stores settled dates, on the choices `where` keeps; `settled` is their name in it. */
function storeDates(settled: readonly SettledChoice[], where: SQL) {
  const table = sessionSharingChoices
  return db
    .update(table)
    .set({ heldDates: sql`settled."heldDates"`, updatedAt: sql`now()` })
    .from(
      sql`jsonb_to_recordset(${JSON.stringify(settled)}::jsonb) as settled(id uuid, "seriesId" uuid, "heldDates" jsonb, version text)`,
    )
    .where(and(sql`${table.id} = settled.id`, sql`${table.seriesId} = settled."seriesId"`, where))
}

/** `storeDates` for a statement that names the series it took `claimed`: theirs alone. */
export function storeClaimedDates(settled: readonly SettledChoice[]): SQL {
  return sql`${storeDates(settled, sql`settled."seriesId" in (select id from claimed)`)}`
}

/**
 * `storeDates` for a save's batch: a choice written since it was read, by
 * another save or earlier in the batch, keeps its own.
 */
export function storeReadDates(userId: string, settled: readonly Required<SettledChoice>[]) {
  const table = sessionSharingChoices
  return storeDates(
    settled,
    sql`${table.userId} = ${userId} and ${table}.xmin::text = settled.version`,
  )
}
