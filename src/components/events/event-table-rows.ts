// Serializes one page of `getEventTable` into the Events table's client props.
// A plain module (no 'use client'): the page builds these rows on the server,
// so only plain data crosses into the client row components.
import type { EventTableData } from '@/server/queries/event-table'
import type { EventRowDb } from '@/server/queries/events'
import type { SeriesRowDb } from '@/server/queries/series'
import type { EventActionsRow, SeriesActionsRow } from '@/components/habits/use-row-actions'
import { nextSeriesStart } from '@/lib/habits'
import { computeWeeklyFit, computeWeeklyStreak } from '@/lib/weekly-fit'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import type { GoalLabel } from '@/server/queries/goals'
import { eventFollowsGoogle, type ImportedTargets } from '@/lib/google-import'

/** A series row: a habit (tracked) or a repeating event. */
export interface SeriesTableRowData {
  readonly kind: 'series'
  readonly series: SeriesActionsRow
  /** Earliest future occurrence (ISO), or null when none is scheduled. */
  readonly nextStartIso: string | null
  /** Completed sessions in the viewer's week, tracked or not (shown once tracked). */
  readonly completedThisWeek: number
  /** Consecutive weeks the weekly target was met. */
  readonly streak: number
  /** The active goals this series works toward ("for: <goal>"), by title. */
  readonly goals: readonly GoalLabel[]
}

/** A one-off row: an event with no series, which can be tracked on its own. */
export interface EventTableRowData {
  readonly kind: 'event'
  readonly event: EventActionsRow
  readonly tracked: boolean
}

export type EventsTableRowData = SeriesTableRowData | EventTableRowData

function toIso(date: Date | null): string | null {
  return date?.toISOString() ?? null
}

// A plain integer column, zod-validated at write time to one of the offered
// lead times; the dialog contract narrows it to that union.
function toRemindMinutes(value: number | null): RemindMinutesBefore | null {
  return value as RemindMinutesBefore | null
}

/**
 * The edit and delete dialogs' view of a series row. `importedSeriesIds`
 * (`importedTargets`'s `unfixedSeriesIds`) marks a series Google still writes (#444, #477).
 */
export function toSeriesActionsRow(
  series: SeriesRowDb,
  importedSeriesIds: ReadonlySet<string>,
): SeriesActionsRow {
  return {
    id: series.id,
    title: series.title,
    description: series.description,
    location: series.location,
    color: series.color,
    visibility: series.visibility,
    locationVisible: series.locationVisible,
    descriptionVisible: series.descriptionVisible,
    tracked: series.tracked,
    weeklyTarget: series.weeklyTarget,
    fixed: series.fixed,
    freq: series.freq,
    weekdays: series.weekdays,
    dayOfMonth: series.dayOfMonth,
    nthOrdinal: series.nthOrdinal,
    nthWeekday: series.nthWeekday,
    month: series.month,
    startMinutes: series.startMinutes,
    durationMin: series.durationMin,
    until: toIso(series.until),
    details: parseStoredDetails(series.details, 'series'),
    remindMinutesBefore: toRemindMinutes(series.remindMinutesBefore),
    imported: importedSeriesIds.has(series.id),
  }
}

function toEventActionsRow(
  event: EventRowDb,
  imported: ImportedTargets,
  now: Date,
): EventActionsRow {
  return {
    id: event.id,
    title: event.title,
    startAt: toIso(event.startAt),
    endAt: toIso(event.endAt),
    allDay: event.allDay,
    color: event.color,
    location: event.location,
    description: event.description,
    status: event.status,
    visibility: event.visibility,
    locationVisible: event.locationVisible,
    descriptionVisible: event.descriptionVisible,
    fixed: event.fixed,
    details: parseStoredDetails(event.details, 'event'),
    remindMinutesBefore: toRemindMinutes(event.remindMinutesBefore),
    imported: eventFollowsGoogle(event, imported, now),
  }
}

/**
 * The page's rows in display order. Fit and streak are computed for every
 * series, tracked or not, so the track switch can show progress the moment it
 * flips; `timeZone` is the viewer's, so "this week" is their Sunday–Saturday.
 * `labelsBySeries` (`getGoalLabelsBySeries`) names each series' goals, and
 * `imported` (`importedTargets`) becomes one boolean per row (#444).
 */
export function toEventsTableRows(
  data: Pick<EventTableData, 'entries' | 'occurrences'>,
  now: Date,
  timeZone: string,
  labelsBySeries: Readonly<Record<string, readonly GoalLabel[]>>,
  imported: ImportedTargets,
): EventsTableRowData[] {
  return data.entries.map((entry): EventsTableRowData => {
    if (entry.kind === 'event') {
      return {
        kind: 'event',
        event: toEventActionsRow(entry.event, imported, now),
        tracked: entry.event.tracked,
      }
    }
    const { series } = entry
    return {
      kind: 'series',
      series: toSeriesActionsRow(series, imported.unfixedSeriesIds),
      nextStartIso: toIso(nextSeriesStart(series.id, data.occurrences, now)),
      completedThisWeek: computeWeeklyFit(series, data.occurrences, now, timeZone).completed,
      streak: computeWeeklyStreak(series, data.occurrences, now, timeZone),
      goals: labelsBySeries[series.id] ?? [],
    }
  })
}
