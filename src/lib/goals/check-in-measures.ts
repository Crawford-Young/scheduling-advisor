import { inputUnitOf } from '@/lib/goals/view'
import {
  MAX_MEASURE_VALUE,
  canonicalEntryValue,
  type CheckInMeasureEntryInput,
  type EntryUnit,
} from '@/lib/schemas/goals'
import { fromCanonical, roundForDisplay, type MeasureDimension, type UnitPrefs } from '@/lib/units'
import type { CheckInPromptMeasure } from '@/server/queries/goals'

// The goal measures a check-in asks for (cybond-specs#39, slice 2). Pure: the
// prompts and the viewer's units in; fields, drafts and the entries a save
// sends out. Parsing follows the goal page's log form: a typed amount, hours
// and minutes, or Done / Not done. Every field is optional, so a blank one is
// skipped, and emptying a pre-filled field is no change: the logged entry
// stays until it is deleted on the goal page. A value the server would refuse
// (unreadable text, negative, 1,000,000 or more, a fractional count, out of
// range once converted) is refused here first, named for its measure (#249).

const MINUTES_PER_HOUR = 60
const DONE_THRESHOLD = 0.5
const NOT_A_NUMBER = 'Enter a number'
const NOT_NEGATIVE = 'Enter zero or more'
const TOO_LONG = 'Enter a shorter time'
const TOO_LARGE = `Enter less than ${MAX_MEASURE_VALUE.toLocaleString('en-US')}`

/** The number boxes a draft has. */
export type MeasureDraftPart = 'amount' | 'hours' | 'minutes'

/** What a measure's fields hold, as typed. `done` is '1', '0' or '' (not answered). */
export interface MeasureDraft {
  readonly amount: string
  readonly hours: string
  readonly minutes: string
  readonly done: string
  /**
   * The boxes holding text the browser could not read as a number: a number
   * input then reports '' for it, which would otherwise read as blank.
   */
  readonly unreadable?: Readonly<Partial<Record<MeasureDraftPart, boolean>>>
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

interface Refused {
  /** The refusal, before the measure's name is added. */
  readonly refused: string
}

/** Null for a blank field, the refusal for one that cannot be read, else the typed number. */
function parsedValue(dimension: MeasureDimension, draft: MeasureDraft): number | Refused | null {
  if (dimension === 'done') return draft.done === '' ? null : Number(draft.done)
  const parts: readonly MeasureDraftPart[] =
    dimension === 'duration' ? ['hours', 'minutes'] : ['amount']
  if (parts.some((part) => draft.unreadable?.[part] === true)) return { refused: NOT_A_NUMBER }
  if (parts.every((part) => draft[part] === '')) return null
  const numbers = parts.map((part) => Number(draft[part] || 0))
  if (numbers.some(Number.isNaN)) return { refused: NOT_A_NUMBER }
  if (Math.min(...numbers) < 0) return { refused: NOT_NEGATIVE }
  const [first, minutes] = numbers as [number, number?]
  return minutes === undefined ? first : first * MINUTES_PER_HOUR + minutes
}

/** Why the server would refuse a typed value, or null: its range, then its stored form. */
function valueRefusal(field: CheckInMeasureField, value: number): string | null {
  if (value >= MAX_MEASURE_VALUE) return field.dimension === 'duration' ? TOO_LONG : TOO_LARGE
  const canonical = canonicalEntryValue(field.dimension, value, field.inputUnit ?? undefined)
  return 'error' in canonical ? canonical.error : null
}

/** A refusal named for its measure, so the field at fault is marked. */
function refusal(field: CheckInMeasureField, reason: string): MeasureEntryError {
  return { error: `${reason} for ${field.name}`, measureId: field.id }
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
    if (typeof value !== 'number') return refusal(field, value.refused)
    const refused = valueRefusal(field, value)
    if (refused !== null) return refusal(field, refused)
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
