// "All in series" from an edit-dialog save (cybond-specs#26 part 2): what the
// save changed on one series occurrence, as updateSeriesOccurrences' input.
// Pure and client-safe. Day math reads LOCAL Date getters (local-wall-clock).
import type { EventFormValues } from '@/components/forms/event-form-dialog'
import {
  editTimeFields,
  wallClockSlotStart,
  type TypedTime,
} from '@/components/forms/event-form-submit'
import { changedText, type TextFields } from '@/lib/changed-text'
import { changedDetails, changedSharing, type SharingSeed } from '@/lib/changed-sharing'
import { slotEnd, zonedWallClock } from '@/lib/series-generation'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import type { Visibility } from '@/lib/schemas/visibility'
import type { WallClockSlot } from '@/lib/wall-clock-slot'

const MINUTES_PER_HOUR = 60

/** The stored row an edit form opened over (the calendar's `AppCalendarEvent`). */
export interface SeriesScopeRow extends TextFields {
  readonly start: string
  readonly end: string
  readonly allDay?: boolean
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

/** The time part of a series write. */
export interface SeriesScopeTime {
  readonly startAt?: string
  readonly endAt?: string
  readonly allDay?: boolean
  /** The typed slot of a time in a spring-forward gap (#616), with its instants. */
  readonly wallClockSlot?: WallClockSlot
}

/** updateSeriesOccurrences' input, minus the event id, allowFixed and timeSeen. */
export interface SeriesScopeEdit extends SeriesScopeTime {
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

/**
 * A form's time as a series write takes it: a time typed in a spring-forward gap
 * (#616) at the instants generation puts its slot, beside that slot. Null when
 * there is no time.
 */
export function seriesScopeTime(typed: TypedTime): SeriesScopeTime | null {
  const { startAt, endAt, allDay = false, wallClockSlot: slot } = typed
  if (typeof startAt !== 'string' || typeof endAt !== 'string') return null
  if (slot === undefined) return { startAt, endAt, allDay }
  return { ...slotTimes(startAt, slot), allDay, wallClockSlot: slot }
}

/**
 * The fields besides the time an edit changed. The words, colour and reminder
 * are measured against `opening`, the row the form opened over (`changedText`),
 * and the sharing, Fixed and details against its `seed`, never the row as it
 * stands now: what was set elsewhere since then stands (#945).
 */
export function changedFields(
  values: EventFormValues,
  opening: TextFields | undefined,
  seed: EditSeed,
): SeriesScopeFields {
  return {
    ...changedText(values, opening),
    ...changedSharing(values, seed),
    ...(values.fixed !== undefined && values.fixed !== seed.fixed ? { fixed: values.fixed } : {}),
    // The dialog emits `details` only when the list changed.
    ...changedDetails(values.details, seed.details),
  }
}

/**
 * The save's changes against the row the form opened over: only the changed
 * fields (`changedFields`), plus the time only when `editTimeFields` sends it:
 * not when it reads as that row (the dialog re-builds it from minute fields on
 * one date, so an untouched time need not equal the stored instants, #139), and
 * not when the event the dialog opened fixed stays fixed. Everything is measured
 * against `opening` and `seed`, what the dialog opened with, never the row as it
 * stands now: a stale `fixed: false` never lifts the server's fixed guard on a
 * row fixed since then (#945), and a field saved elsewhere since then stands. A
 * time typed in a spring-forward gap (#616) always changed (no row shows one).
 * Null when nothing changed, so the calendar asks no question and saves as for
 * any event.
 */
export function seriesScopeEdit(
  values: EventFormValues,
  opening: SeriesScopeRow,
  seed: EditSeed,
): SeriesScopeEdit | null {
  const fields = changedFields(values, opening, seed)
  const sent = editTimeFields(values, seed.fixed, opening)
  const time = seriesScopeTime({ ...sent, wallClockSlot: values.wallClockSlot })
  if (time === null && Object.keys(fields).length === 0) return null
  return { ...time, fields }
}
