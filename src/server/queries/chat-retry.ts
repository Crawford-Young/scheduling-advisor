import { and, asc, eq, gte, isNull, lt, or } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, measureEntries, measures } from '@/db/schema'
import { titleMatches } from '@/lib/chat/event-target'
import type { SeriesLabelInput } from '@/lib/pattern-label'
import type { MeasureDimension } from '@/lib/units'
import { notLinked, seriesNotLinked } from '@/server/google-import/skip-slots'

// What a Retry of a cut-off Cy reply reads (docs/agents/chat.md): what changed
// since the question, and whether a write it is about to propose is already
// saved. Plain module, never 'use server' and never client-reachable: every
// read is bound to the caller's `userId`, derived from the session first.
//
// `since` is the question's own `createdAt`; a row stamped at that very instant
// counts. The time window is the only evidence: no row says that Cy wrote it,
// so the person's own edit since counts too. Imported rows never do.

export interface ChangedEvent {
  readonly id: string
  readonly title: string
  readonly startAt: Date | null
  readonly allDay: boolean
  readonly seriesId: string | null
  /** `added` when created since the question, whatever was edited after. */
  readonly change: 'added' | 'changed'
}

/** A series created since the question, with the fields its pattern label reads. */
export interface ChangedSeries extends SeriesLabelInput {
  readonly id: string
  readonly title: string
}

export interface ChangedMeasureEntry {
  readonly id: string
  readonly measureName: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
  /** In the measure's canonical unit. */
  readonly value: number
  readonly localDate: string
}

export interface ChangesSince {
  readonly events: readonly ChangedEvent[]
  readonly series: readonly ChangedSeries[]
  readonly measureEntries: readonly ChangedMeasureEntry[]
}

export interface WantedEvent {
  readonly title: string
  readonly startAt: Date
}

export interface SavedEvent {
  readonly id: string
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly seriesId: string | null
}

export interface WantedSeries {
  readonly title: string
  readonly freq: SeriesLabelInput['freq']
  /** Weekly only, in any order; null for any other pattern. */
  readonly weekdays: readonly number[] | null
  readonly startMinutes: number
  /** The first start, stored as the series' anchor. */
  readonly startsAt: Date
}

export interface SavedSeries extends ChangedSeries {
  readonly startsAt: Date | null
}

export interface WantedMeasureEntry {
  readonly measureId: string
  /** In the measure's canonical unit, as `canonicalEntryValue` gives it. */
  readonly value: number
  readonly localDate: string
}

export interface SavedMeasureEntry extends WantedMeasureEntry {
  readonly id: string
}

const SERIES_COLUMNS = {
  id: eventSeries.id,
  title: eventSeries.title,
  freq: eventSeries.freq,
  weekdays: eventSeries.weekdays,
  dayOfMonth: eventSeries.dayOfMonth,
  nthOrdinal: eventSeries.nthOrdinal,
  nthWeekday: eventSeries.nthWeekday,
  month: eventSeries.month,
  startMinutes: eventSeries.startMinutes,
  durationMin: eventSeries.durationMin,
  until: eventSeries.until,
}

/** An event's own series: a left join, so an event in none keeps its row. */
const SERIES_OF_EVENT = and(
  eq(eventSeries.id, events.seriesId),
  eq(eventSeries.userId, events.userId),
)

async function changedEventsSince(userId: string, since: Date): Promise<readonly ChangedEvent[]> {
  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      allDay: events.allDay,
      seriesId: events.seriesId,
      createdAt: events.createdAt,
    })
    .from(events)
    .leftJoin(eventSeries, SERIES_OF_EVENT)
    .where(
      and(
        eq(events.userId, userId),
        or(gte(events.createdAt, since), gte(events.updatedAt, since)),
        // An occurrence counts only as a change to one that was there before:
        // generation makes new ones, and a new series is listed as itself.
        or(
          isNull(events.seriesId),
          and(lt(events.createdAt, since), lt(eventSeries.createdAt, since)),
        ),
        notLinked(),
        seriesNotLinked(),
      ),
    )
    .orderBy(asc(events.startAt), asc(events.id))
  return rows.map(({ createdAt, ...event }) => ({
    ...event,
    change: createdAt >= since ? 'added' : 'changed',
  }))
}

/** Created since only: the generation sweep restamps `updated_at` on any series. */
async function newSeriesSince(userId: string, since: Date): Promise<readonly ChangedSeries[]> {
  return db
    .select(SERIES_COLUMNS)
    .from(eventSeries)
    .where(
      and(eq(eventSeries.userId, userId), gte(eventSeries.createdAt, since), seriesNotLinked()),
    )
    .orderBy(asc(eventSeries.createdAt), asc(eventSeries.id))
}

async function newMeasureEntriesSince(
  userId: string,
  since: Date,
): Promise<readonly ChangedMeasureEntry[]> {
  return db
    .select({
      id: measureEntries.id,
      measureName: measures.name,
      dimension: measures.dimension,
      freeUnit: measures.freeUnit,
      value: measureEntries.value,
      localDate: measureEntries.localDate,
    })
    .from(measureEntries)
    .innerJoin(
      measures,
      and(eq(measures.id, measureEntries.measureId), eq(measures.userId, measureEntries.userId)),
    )
    .where(and(eq(measureEntries.userId, userId), gte(measureEntries.createdAt, since)))
    .orderBy(asc(measureEntries.createdAt), asc(measureEntries.id))
}

/** The person's calendar and measure changes since the question, for the Retry note. */
export async function readChangesSince(userId: string, since: Date): Promise<ChangesSince> {
  const [changedEvents, series, entries] = await Promise.all([
    changedEventsSince(userId, since),
    newSeriesSince(userId, since),
    newMeasureEntriesSince(userId, since),
  ])
  return { events: changedEvents, series, measureEntries: entries }
}

/** The event created since with this title and start, or null. Its end may differ. */
export async function savedEventSince(
  userId: string,
  since: Date,
  wanted: WantedEvent,
): Promise<SavedEvent | null> {
  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      seriesId: events.seriesId,
    })
    .from(events)
    .leftJoin(eventSeries, SERIES_OF_EVENT)
    .where(
      and(
        eq(events.userId, userId),
        gte(events.createdAt, since),
        eq(events.startAt, wanted.startAt),
        notLinked(),
        seriesNotLinked(),
      ),
    )
    .orderBy(asc(events.createdAt), asc(events.id))
  return rows.find((row) => titleMatches(row.title, wanted.title)) ?? null
}

function sameWeekdays(stored: readonly number[] | null, wanted: readonly number[] | null): boolean {
  const storedDays = new Set(stored)
  const wantedDays = new Set(wanted)
  return storedDays.size === wantedDays.size && [...wantedDays].every((day) => storedDays.has(day))
}

/** The series created since with this title, pattern and first start, or null. */
export async function savedSeriesSince(
  userId: string,
  since: Date,
  wanted: WantedSeries,
): Promise<SavedSeries | null> {
  const rows = await db
    .select({ ...SERIES_COLUMNS, startsAt: eventSeries.startsAt })
    .from(eventSeries)
    .where(
      and(
        eq(eventSeries.userId, userId),
        gte(eventSeries.createdAt, since),
        eq(eventSeries.freq, wanted.freq),
        eq(eventSeries.startMinutes, wanted.startMinutes),
        eq(eventSeries.startsAt, wanted.startsAt),
        seriesNotLinked(),
      ),
    )
    .orderBy(asc(eventSeries.createdAt), asc(eventSeries.id))
  return (
    rows.find(
      (row) => titleMatches(row.title, wanted.title) && sameWeekdays(row.weekdays, wanted.weekdays),
    ) ?? null
  )
}

/** The measure entry logged since with this value on this day, or null. */
export async function savedMeasureEntrySince(
  userId: string,
  since: Date,
  wanted: WantedMeasureEntry,
): Promise<SavedMeasureEntry | null> {
  const [row] = await db
    .select({
      id: measureEntries.id,
      measureId: measureEntries.measureId,
      value: measureEntries.value,
      localDate: measureEntries.localDate,
    })
    .from(measureEntries)
    .where(
      and(
        eq(measureEntries.userId, userId),
        gte(measureEntries.createdAt, since),
        eq(measureEntries.measureId, wanted.measureId),
        eq(measureEntries.value, wanted.value),
        eq(measureEntries.localDate, wanted.localDate),
      ),
    )
  return row ?? null
}

/** When the event was last written, or null when the person has no such row. */
export async function eventUpdatedAt(userId: string, id: string): Promise<Date | null> {
  const [row] = await db
    .select({ updatedAt: events.updatedAt })
    .from(events)
    .where(and(eq(events.id, id), eq(events.userId, userId)))
  return row?.updatedAt ?? null
}
