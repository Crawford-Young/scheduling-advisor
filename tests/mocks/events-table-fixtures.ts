// Row fixtures for the Events list tests: full database rows, so a builder
// that reads a column the fixture forgot fails to type-check, not silently.
import type { EventRowDb } from '@/server/queries/events'
import type { SeriesRowDb } from '@/server/queries/series'
import type { EventActionsRow, SeriesActionsRow } from '@/components/habits/use-row-actions'
import type { EventListRowData, SeriesListRowData } from '@/components/events/event-table-rows'

const CREATED = new Date('2026-01-01T00:00:00.000Z')

export function seriesRowDb(overrides: Partial<SeriesRowDb> = {}): SeriesRowDb {
  return {
    id: 'ser-1',
    userId: 'user-1',
    title: 'Morning run',
    description: null,
    location: null,
    color: '#22c55e',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: true,
    weeklyTarget: 3,
    details: [],
    fixed: false,
    remindMinutesBefore: null,
    usesGear: false,
    freq: 'weekly',
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 30,
    timeZone: 'UTC',
    startsAt: null,
    until: null,
    generatedThrough: null,
    importOffsetMin: 0,
    wasImported: false,
    importFrom: null,
    importSkips: null,
    dayVariants: [],
    mergedIntoId: null,
    slots: [],
    createdAt: CREATED,
    updatedAt: CREATED,
    ...overrides,
  }
}

export function eventRowDb(overrides: Partial<EventRowDb> = {}): EventRowDb {
  return {
    id: 'evt-1',
    userId: 'user-1',
    seriesId: null,
    seriesSlot: 0,
    movedFromAt: null,
    sharingByHand: null,
    madeBesideMoved: null,
    importKeys: null,
    importDay: null,
    title: 'Dentist',
    description: null,
    location: null,
    startAt: new Date('2026-12-09T15:00:00.000Z'),
    endAt: new Date('2026-12-09T16:00:00.000Z'),
    allDay: false,
    status: 'pending',
    fixed: false,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    details: [],
    remindMinutesBefore: null,
    reminderSentAt: null,
    createdAt: CREATED,
    updatedAt: CREATED,
    ...overrides,
  }
}

export function seriesActionsRow(overrides: Partial<SeriesActionsRow> = {}): SeriesActionsRow {
  return {
    id: 'ser-1',
    title: 'Morning run',
    description: null,
    location: null,
    color: '#22c55e',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: true,
    weeklyTarget: 3,
    fixed: false,
    freq: 'weekly',
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 30,
    until: null,
    details: [],
    remindMinutesBefore: null,
    imported: false,
    usesGear: false,
    dayVariants: [],
    slots: [],
    updatedAt: CREATED.toISOString(),
    ...overrides,
  }
}

export function eventActionsRow(overrides: Partial<EventActionsRow> = {}): EventActionsRow {
  return {
    id: 'evt-1',
    title: 'Dentist',
    startAt: '2026-12-09T15:00:00.000Z',
    endAt: '2026-12-09T16:00:00.000Z',
    allDay: false,
    color: null,
    location: null,
    description: null,
    status: 'pending',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    fixed: false,
    details: [],
    remindMinutesBefore: null,
    imported: false,
    ...overrides,
  }
}

export function seriesTableRow(
  overrides: Partial<Omit<SeriesListRowData, 'kind'>> = {},
): SeriesListRowData {
  return {
    kind: 'series',
    series: seriesActionsRow(),
    nextStartIso: '2026-12-09T07:00:00.000Z',
    nextAllDayEndIso: null,
    zoneNote: null,
    completedThisWeek: 2,
    streak: 4,
    upcomingCount: 12,
    pastCount: 34,
    goals: [],
    undoMergeId: null,
    undoClosed: false,
    ...overrides,
  }
}

export function eventTableRow(
  overrides: Partial<Omit<EventListRowData, 'kind'>> = {},
): EventListRowData {
  return {
    kind: 'event',
    event: eventActionsRow(),
    tracked: false,
    ...overrides,
  }
}
