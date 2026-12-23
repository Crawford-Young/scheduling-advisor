// "All in series" from an edit-dialog save (cybond-specs#26 part 2): what the
// save changed on one series occurrence, as updateSeriesOccurrences' input.
// Pure and client-safe. Day math reads LOCAL Date getters (local-wall-clock).
import type { EventFormValues } from '@/components/forms/event-form-dialog'
import { editTimeFields, wallClockSlotStart } from '@/components/forms/event-form-submit'
import { changedDetails, changedSharing, type SharingSeed } from '@/lib/changed-sharing'
import { slotEnd, zonedWallClock } from '@/lib/series-generation'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import type { Visibility } from '@/lib/schemas/visibility'
import type { WallClockSlot } from '@/lib/wall-clock-slot'

const MINUTES_PER_HOUR = 60

/** The persisted occurrence as the calendar holds it (its `AppCalendarEvent`). */
export interface SeriesScopeRow {
  readonly title: string
  readonly start: string
  readonly end: string
  readonly allDay?: boolean
  readonly color?: string | null
  readonly location?: string | null
  readonly description?: string | null
  readonly remindMinutesBefore?: RemindMinutesBefore | null
}

/**
 * Fixed, the sharing and the detail blocks as the edit dialog opened with them. A save measures
 * them against this, never against the live row, which can be refreshed under
 * the open dialog.
 */
export interface EditSeed extends SharingSeed {
  readonly fixed: boolean
  readonly details: readonly DetailBlock[]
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
  /** Sent with every `details`: the blocks whose Shared the person changed. */
  readonly detailsSharedChanged?: readonly string[]
  readonly remindMinutesBefore?: RemindMinutesBefore | null
}

/** updateSeriesOccurrences' input, minus the event id and allowFixed. */
export interface SeriesScopeEdit {
  readonly startAt?: string
  readonly endAt?: string
  readonly allDay?: boolean
  /** The typed slot of a time in a spring-forward gap (#616), with its instants. */
  readonly wallClockSlot?: WallClockSlot
  readonly fields: SeriesScopeFields
}

// A slot typed in a spring-forward gap (#616) where generation puts it in the
// browser's zone: the start through `wallClockSlotStart` (New York's 02:30 at
// 03:00 EDT, Nuuk's 23:15 at 22:15), the end through `slotEnd` (03:30 EDT; the
// gap's end, Sunday 00:00, for Nuuk's 23:45). The dialog's own instants land
// past the gap, up to an hour off, and can even end before they start.
interface SlotTimes {
  readonly startAt: string
  readonly endAt: string
}

function slotTimes(startAt: string, slot: WallClockSlot): SlotTimes {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const start = wallClockSlotStart(startAt, slot)
  const end = slotEnd(
    timeZone,
    zonedWallClock(timeZone, new Date(start)),
    Math.floor(slot.startMinutes / MINUTES_PER_HOUR),
    slot.startMinutes % MINUTES_PER_HOUR,
    slot.durationMin,
    new Date(start),
  )
  return { startAt: start, endAt: end.toISOString() }
}

function changedFields(
  values: EventFormValues,
  row: SeriesScopeRow,
  seed: EditSeed,
): SeriesScopeFields {
  // The sharing and Fixed against the dialog's seed, not the row: a level or a
  // lock set elsewhere since it opened stands (#945).
  const fields: { -readonly [K in keyof SeriesScopeFields]: SeriesScopeFields[K] } = {
    ...changedSharing(values, seed),
    // The dialog emits `details` only when the list changed.
    ...changedDetails(values.details, seed.details),
  }
  if (values.title !== row.title) fields.title = values.title
  const description = values.description ?? null
  if (description !== (row.description ?? null)) fields.description = description
  const location = values.location ?? null
  if (location !== (row.location ?? null)) fields.location = location
  const color = values.color ?? null
  if (color !== (row.color ?? null)) fields.color = color
  if (values.fixed !== undefined && values.fixed !== seed.fixed) fields.fixed = values.fixed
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
 * the time only when `editTimeFields` sends it: not when it reads as the row
 * (the dialog re-builds it from minute fields on one date, so an untouched time
 * need not equal the stored instants, #139), and not when the event the dialog
 * opened fixed stays fixed. Fixed, the level and the two Shared switches are
 * measured against `seed`, what the dialog opened with, never the live row: each
 * goes only when the person changed it, so a stale `fixed: false` never lifts the
 * server's fixed guard on a row fixed since then (#945), and sharing saved
 * elsewhere since then stands. A time typed in a spring-forward gap (#616) always
 * changed (no row shows one) and goes with its typed `wallClockSlot`, at the
 * instants generation puts that slot. Null when nothing changed, so the calendar
 * asks no question and saves as for any event.
 */
export function seriesScopeEdit(
  values: EventFormValues,
  row: SeriesScopeRow,
  seed: EditSeed,
): SeriesScopeEdit | null {
  const fields = changedFields(values, row, seed)
  const { startAt, endAt, allDay = false } = editTimeFields(values, seed.fixed, row)
  const slot = values.wallClockSlot
  let time: Omit<SeriesScopeEdit, 'fields'> | null = null
  if (typeof startAt === 'string' && typeof endAt === 'string') {
    if (slot !== undefined) time = { ...slotTimes(startAt, slot), allDay, wallClockSlot: slot }
    else time = { startAt, endAt, allDay }
  }
  if (time === null && Object.keys(fields).length === 0) return null
  return { ...time, fields }
}
