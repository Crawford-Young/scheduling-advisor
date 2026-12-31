// Serializes `getEventTable`'s three groups into the Events list's client props.
// A plain module (no 'use client'): the page builds these rows on the server,
// so only plain data crosses into the client row components.
import type {
  EventTableData,
  EventTableEntry,
  SeriesSessionCount,
  SeriesWeekCount,
} from '@/server/queries/event-table'
import type { EventRowDb } from '@/server/queries/events'
import type { SeriesRowDb } from '@/server/queries/series'
import type { EventActionsRow, SeriesActionsRow } from '@/components/habits/use-row-actions'
import { seriesZoneNote } from '@/lib/series-zone-note'
import { weeklyStreakFromCounts, zonedWeekKey } from '@/lib/weekly-fit'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import type { GoalLabel } from '@/server/queries/goals'
import { eventFollowsGoogle, type ImportedTargets } from '@/lib/google-import'

/** A series row: a habit (tracked) or a repeating event. */
export interface SeriesListRowData {
  readonly kind: 'series'
  readonly series: SeriesActionsRow
  /** Earliest future occurrence (ISO), or null when none is scheduled. */
  readonly nextStartIso: string | null
  /** That occurrence's end (ISO) when it is all-day, else null. */
  readonly nextAllDayEndIso: string | null
  /** Whose clock the series' times are on ('Los Angeles time'), when not the viewer's; else null. */
  readonly zoneNote: string | null
  /** Sessions it holds now that are not over (or have no time), as its expanded list counts. */
  readonly upcomingCount: number
  /** The rest of its sessions, those of series merged into it included. */
  readonly pastCount: number
  /** Completed sessions in the viewer's week, tracked or not (shown once tracked). */
  readonly completedThisWeek: number
  /** Consecutive weeks the weekly target was met. */
  readonly streak: number
  /** The active goals this series works toward ("for: <goal>"), by title. */
  readonly goals: readonly GoalLabel[]
  /** The merge that made this series, while it can still be undone (cybond-specs#57); else null. */
  readonly undoMergeId: string | null
  /** A later change closed that Undo, so the row says why it is gone. */
  readonly undoClosed: boolean
}

/** A one-off row: an event with no series, which can be tracked on its own. */
export interface EventListRowData {
  readonly kind: 'event'
  readonly event: EventActionsRow
  readonly tracked: boolean
}

export type EventsListRowData = SeriesListRowData | EventListRowData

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
 * (`importedTargets`) marks a series Google still writes (#444).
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
    usesGear: series.usesGear,
    dayVariants: series.dayVariants,
    slots: series.slots,
    updatedAt: series.updatedAt.toISOString(),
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

/** One group's rows, in display order, and how many entries match in all. */
export interface EventRowGroup {
  readonly rows: readonly EventsListRowData[]
  /** May exceed `rows.length`: a group shows at most `EVENTS_GROUP_LIMIT`. */
  readonly count: number
}

export interface EventGroupsData {
  readonly upcoming: EventRowGroup
  readonly recurring: EventRowGroup
  readonly past: EventRowGroup
}

/** One of a week's counts, by series then week key: all completed sessions, or the tracked ones. */
function weeksBySeries(
  weekCounts: readonly SeriesWeekCount[],
  field: 'count' | 'trackedCount',
): Map<string, Map<string, number>> {
  const bySeries = new Map<string, Map<string, number>>()
  for (const row of weekCounts) {
    const weeks = bySeries.get(row.seriesId) ?? new Map<string, number>()
    weeks.set(row.week, row[field])
    bySeries.set(row.seriesId, weeks)
  }
  return bySeries
}

/** Each shown series' session totals, its merged members' entries added up. */
function totalsBySeries(
  sessionCounts: readonly SeriesSessionCount[],
): Map<string, SeriesSessionCount> {
  const totals = new Map<string, SeriesSessionCount>()
  for (const { seriesId, upcoming, past } of sessionCounts) {
    const sum = totals.get(seriesId)
    totals.set(seriesId, {
      seriesId,
      upcoming: (sum?.upcoming ?? 0) + upcoming,
      past: (sum?.past ?? 0) + past,
    })
  }
  return totals
}

/**
 * The list's three groups, rows in display order. Fit and streak are read
 * for every series, tracked or not, so the track switch can show progress the
 * moment it flips: this week's fit counts every completed session, the streak
 * only those done while tracked (#798); "this week" is the Sunday–Saturday of `data.weekZone`, the
 * zone the query keyed its counts in (the viewer's, or UTC as a fallback).
 * `labelsBySeries` (`getGoalLabelsBySeries`) names each series' goals, and
 * `imported` (`importedTargets`) becomes one boolean per row (#444), and
 * `undoableMerges` (`undoableMergesFor`: merged series id to merge id) the merge
 * a row's Undo names; `undoClosed` the series whose Undo a change closed.
 */
export function toEventGroups(
  data: EventTableData,
  now: Date,
  labelsBySeries: Readonly<Record<string, readonly GoalLabel[]>>,
  imported: ImportedTargets,
  undoableMerges: ReadonlyMap<string, string> = new Map(),
  undoClosed: ReadonlySet<string> = new Set(),
): EventGroupsData {
  const done = weeksBySeries(data.weekCounts, 'count')
  const doneTracked = weeksBySeries(data.weekCounts, 'trackedCount')
  const thisWeek = zonedWeekKey(now, data.weekZone)
  const sessions = totalsBySeries(data.sessionCounts)
  const toRow = (entry: EventTableEntry): EventsListRowData => {
    if (entry.kind === 'event') {
      return {
        kind: 'event',
        event: toEventActionsRow(entry.event, imported, now),
        tracked: entry.event.tracked,
      }
    }
    const { series } = entry
    const tracked = doneTracked.get(series.id) ?? new Map<string, number>()
    return {
      kind: 'series',
      series: toSeriesActionsRow(series, imported.seriesIds),
      nextStartIso: toIso(entry.nextStart),
      nextAllDayEndIso: toIso(entry.nextAllDayEnd),
      zoneNote: seriesZoneNote(series.timeZone, data.weekZone, entry.nextStart ?? now),
      upcomingCount: sessions.get(series.id)?.upcoming ?? 0,
      pastCount: sessions.get(series.id)?.past ?? 0,
      completedThisWeek: done.get(series.id)?.get(thisWeek) ?? 0,
      streak: weeklyStreakFromCounts(tracked, series.weeklyTarget, now, data.weekZone),
      goals: labelsBySeries[series.id] ?? [],
      undoMergeId: undoableMerges.get(series.id) ?? null,
      undoClosed: undoClosed.has(series.id),
    }
  }
  const group = ({ entries, count }: EventTableData['past']): EventRowGroup => ({
    rows: entries.map(toRow),
    count,
  })
  return {
    upcoming: group(data.upcoming),
    recurring: group(data.recurring),
    past: group(data.past),
  }
}
