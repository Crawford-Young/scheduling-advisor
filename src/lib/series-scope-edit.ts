// "All in series" from an edit-dialog save (cybond-specs#26 part 2): what the
// save changed on one series occurrence, as updateSeriesOccurrences' input.
// Pure and client-safe. Day math reads LOCAL Date getters (local-wall-clock).
import type { EventFormValues } from '@/components/forms/event-form-dialog'
import { editTimeFields } from '@/components/forms/event-form-submit'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import type { Visibility } from '@/lib/schemas/visibility'

const MS_PER_MINUTE = 60 * 1000

/** The persisted occurrence as the calendar holds it (its `AppCalendarEvent`). */
export interface SeriesScopeRow {
  readonly title: string
  readonly start: string
  readonly end: string
  readonly allDay?: boolean
  readonly color?: string | null
  readonly location?: string | null
  readonly description?: string | null
  readonly visibility: Visibility
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly fixed?: boolean
  readonly remindMinutesBefore?: RemindMinutesBefore | null
}

/** The fill fields "All in series" writes (`seriesOccurrenceFieldsSchema`). */
export interface SeriesScopeFields {
  readonly title?: string
  readonly description?: string | null
  readonly location?: string | null
  readonly color?: string | null
  readonly visibility?: Visibility
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly fixed?: boolean
  readonly details?: readonly DetailBlock[]
  readonly remindMinutesBefore?: RemindMinutesBefore | null
}

/** updateSeriesOccurrences' input, minus the event id and allowFixed. */
export interface SeriesScopeEdit {
  readonly startAt?: string
  readonly endAt?: string
  readonly allDay?: boolean
  readonly fields: SeriesScopeFields
}

function minute(iso: string): number {
  return Math.floor(new Date(iso).getTime() / MS_PER_MINUTE)
}

function localDay(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

// The dialog re-builds the time from minute fields (seconds dropped; all-day
// as local 00:00–23:59), so an untouched time need not equal the stored
// instants: timed compares to the minute, all-day compares the local days.
function timeChanged(start: string, end: string, allDay: boolean, row: SeriesScopeRow): boolean {
  if (allDay !== (row.allDay ?? false)) return true
  if (allDay) return localDay(start) !== localDay(row.start) || localDay(end) !== localDay(row.end)
  return minute(start) !== minute(row.start) || minute(end) !== minute(row.end)
}

function changedFields(values: EventFormValues, row: SeriesScopeRow): SeriesScopeFields {
  const fields: { -readonly [K in keyof SeriesScopeFields]: SeriesScopeFields[K] } = {}
  if (values.title !== row.title) fields.title = values.title
  const description = values.description ?? null
  if (description !== (row.description ?? null)) fields.description = description
  const location = values.location ?? null
  if (location !== (row.location ?? null)) fields.location = location
  const color = values.color ?? null
  if (color !== (row.color ?? null)) fields.color = color
  if (values.visibility !== undefined && values.visibility !== row.visibility) {
    fields.visibility = values.visibility
  }
  if (values.locationVisible !== undefined && values.locationVisible !== row.locationVisible) {
    fields.locationVisible = values.locationVisible
  }
  if (
    values.descriptionVisible !== undefined &&
    values.descriptionVisible !== row.descriptionVisible
  ) {
    fields.descriptionVisible = values.descriptionVisible
  }
  if (values.fixed !== undefined && values.fixed !== (row.fixed ?? false)) {
    fields.fixed = values.fixed
  }
  // The dialog emits `details` only when the list changed.
  if (values.details !== undefined) fields.details = values.details
  if (
    values.remindMinutesBefore !== undefined &&
    values.remindMinutesBefore !== (row.remindMinutesBefore ?? null)
  ) {
    fields.remindMinutesBefore = values.remindMinutesBefore
  }
  return fields
}

/**
 * The save's changes against the persisted row: only the changed fields, plus
 * the time only when it changed (and only when `editTimeFields` would send it:
 * a stored fixed event that stays fixed sends none). Null when nothing
 * changed, so the calendar asks no question and saves as for any event.
 */
export function seriesScopeEdit(
  values: EventFormValues,
  row: SeriesScopeRow,
): SeriesScopeEdit | null {
  const fields = changedFields(values, row)
  const { startAt, endAt, allDay = false } = editTimeFields(values, row.fixed ?? false)
  const time =
    typeof startAt === 'string' &&
    typeof endAt === 'string' &&
    timeChanged(startAt, endAt, allDay, row)
      ? { startAt, endAt, allDay }
      : null
  if (time === null && Object.keys(fields).length === 0) return null
  return { ...time, fields }
}
