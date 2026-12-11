import { inputUnitOf } from '@/lib/goals/view'
import type { CheckInMeasureEntryInput, EntryUnit } from '@/lib/schemas/goals'
import { fromCanonical, roundForDisplay, type MeasureDimension, type UnitPrefs } from '@/lib/units'
import type { CheckInPromptMeasure } from '@/server/queries/goals'

// The goal measures a check-in asks for (cybond-specs#39, slice 2). Pure: the
// prompts and the viewer's units in; fields, drafts and the entries a save
// sends out. Parsing follows the goal page's log form: a typed amount, hours
// and minutes, or Done / Not done. Every field is optional, so a blank one is
// skipped, and emptying a pre-filled field is no change: the logged entry
// stays until it is deleted on the goal page.

const MINUTES_PER_HOUR = 60
const DONE_THRESHOLD = 0.5

/** What a measure's fields hold, as typed. `done` is '1', '0' or '' (not answered). */
export interface MeasureDraft {
  readonly amount: string
  readonly hours: string
  readonly minutes: string
  readonly done: string
}

export const BLANK_MEASURE_DRAFT: MeasureDraft = { amount: '', hours: '', minutes: '', done: '' }

export interface CheckInMeasureField {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
  /** The unit a typed value is in (mass and distance), else null. */
  readonly inputUnit: EntryUnit | null
  /** The value this check-in already logged, in the viewer's units; blank before one. */
  readonly initial: MeasureDraft
}

export type MeasureDrafts = Readonly<Record<string, MeasureDraft>>

interface MeasureEntriesChanged {
  readonly entries: readonly CheckInMeasureEntryInput[]
}
interface MeasureEntryError {
  readonly error: string
  readonly measureId: string
}
export type ChangedMeasureEntries = MeasureEntriesChanged | MeasureEntryError

/** A saved canonical value as the fields show it. */
function draftOf(dimension: MeasureDimension, saved: number, prefs: UnitPrefs): MeasureDraft {
  if (dimension === 'done') {
    return { ...BLANK_MEASURE_DRAFT, done: saved >= DONE_THRESHOLD ? '1' : '0' }
  }
  if (dimension === 'duration') {
    const total = Math.round(saved)
    return {
      ...BLANK_MEASURE_DRAFT,
      hours: String(Math.floor(total / MINUTES_PER_HOUR)),
      minutes: String(total % MINUTES_PER_HOUR),
    }
  }
  const shown = roundForDisplay(dimension, fromCanonical(dimension, saved, prefs))
  return { ...BLANK_MEASURE_DRAFT, amount: String(shown) }
}

/** One field per prompt measure, in prompt order, pre-filled from what was saved. */
export function checkInMeasureFields(
  prompts: readonly CheckInPromptMeasure[],
  prefs: UnitPrefs,
): CheckInMeasureField[] {
  return prompts.map(({ id, name, dimension, freeUnit, saved }) => ({
    id,
    name,
    dimension,
    freeUnit,
    inputUnit: inputUnitOf(dimension, prefs),
    initial: saved === null ? BLANK_MEASURE_DRAFT : draftOf(dimension, saved, prefs),
  }))
}

/** "Run distance (km)", "Pages read (pages)", or the bare name when no unit is typed. */
export function measureFieldLabel(field: CheckInMeasureField): string {
  const unit = field.inputUnit ?? field.freeUnit
  return unit === null ? field.name : `${field.name} (${unit})`
}

/** Null for a blank field, NaN for a refused (negative) one, else the typed number. */
function parsedValue(dimension: MeasureDimension, draft: MeasureDraft): number | null {
  if (dimension === 'done') return draft.done === '' ? null : Number(draft.done)
  if (dimension === 'duration') {
    if (draft.hours === '' && draft.minutes === '') return null
    const hours = Number(draft.hours || 0)
    const minutes = Number(draft.minutes || 0)
    return Math.min(hours, minutes) < 0 ? Number.NaN : hours * MINUTES_PER_HOUR + minutes
  }
  if (draft.amount === '') return null
  const value = Number(draft.amount)
  return value < 0 ? Number.NaN : value
}

/**
 * The entries a save sends: each non-blank field whose value differs from the
 * one last saved (`saved`, else the pre-filled value), or the first refusal.
 */
export function changedMeasureEntries(
  fields: readonly CheckInMeasureField[],
  drafts: MeasureDrafts,
  saved: MeasureDrafts,
): ChangedMeasureEntries {
  const entries: CheckInMeasureEntryInput[] = []
  for (const field of fields) {
    const value = parsedValue(field.dimension, drafts[field.id] ?? field.initial)
    if (value === null) continue
    if (Number.isNaN(value)) {
      return { error: `Enter zero or more for ${field.name}`, measureId: field.id }
    }
    if (value === parsedValue(field.dimension, saved[field.id] ?? field.initial)) continue
    entries.push(
      field.inputUnit === null
        ? { measureId: field.id, value }
        : { measureId: field.id, value, unit: field.inputUnit },
    )
  }
  return { entries }
}

/** True when a save would send something, or refuse something. */
export function measureDraftsDirty(
  fields: readonly CheckInMeasureField[],
  drafts: MeasureDrafts,
  saved: MeasureDrafts,
): boolean {
  const changed = changedMeasureEntries(fields, drafts, saved)
  return 'error' in changed || changed.entries.length > 0
}
