// The session page's check-in draft (habits slice 5): which fields each dose
// asks for, how they prefill (from the plan, or from a saved check-in), and how
// a draft becomes `CheckInResults`. Pure and client-safe — no db, auth or AI.

import {
  checkInResultsSchema,
  type CheckInActual,
  type CheckInResult,
  type CheckInResults,
  type CheckInStatus,
  type Dose,
  type SessionItem,
} from '@/lib/schemas/session-plan'
import { NOT_A_NUMBER, boxText, parseTypedNumber } from '@/lib/typed-number'

export type CheckInInputMode = 'numeric' | 'decimal'

export interface CheckInField {
  readonly label: string
  readonly inputMode: CheckInInputMode
}

/** The number fields one item's check-in asks for, under one legend. */
export interface CheckInFieldGroup {
  readonly legend: string
  readonly fields: readonly CheckInField[]
  /** Sets and holds also record the weight used, as free text. */
  readonly hasWeight: boolean
}

/** One item's editable check-in. Numbers stay strings so a field can be cleared. */
export interface ItemDraft {
  /** null until the user (or a finished timer) chooses. */
  readonly status: CheckInStatus | null
  /** Index-aligned with `checkInFieldGroup(dose).fields`. */
  readonly values: readonly string[]
  readonly weight: string
  readonly note: string
}

/** A saved check-in as the session page receives it. */
export interface SavedCheckIn {
  readonly routeId: string | null
  readonly results: CheckInResults
  /** When it was last saved, as an ISO instant: of two readings, the later one holds. */
  readonly updatedAt: string
}

interface CheckInBuilt {
  readonly results: CheckInResults
}
interface CheckInDraftError {
  readonly error: string
  /** Names the item at fault, when the problem is one item's. */
  readonly itemId?: string
}
export type BuildCheckInResult = CheckInBuilt | CheckInDraftError

const WHOLE_NUMBER = /^\d+$/
/** A check-in refuses a decimal left unfinished, "2." or "2,". */
const TRAILING_MARK = /[.,]$/
const OUT_OF_RANGE_ERROR = 'Some numbers are too large to save.'

function sideLabels(prefix: string, count: number, perSide: boolean | undefined): CheckInField[] {
  const fields: CheckInField[] = []
  for (let i = 1; i <= count; i++) {
    if (perSide === true) {
      fields.push({ label: `${prefix} ${i} left`, inputMode: 'numeric' })
      fields.push({ label: `${prefix} ${i} right`, inputMode: 'numeric' })
    } else {
      fields.push({ label: `${prefix} ${i}`, inputMode: 'numeric' })
    }
  }
  return fields
}

/** Each dose kind's own measure: reps per set, seconds per hold, minutes, or rounds. */
export function checkInFieldGroup(dose: Dose): CheckInFieldGroup {
  switch (dose.kind) {
    case 'sets':
      return {
        legend: 'Reps per set',
        fields: sideLabels('Set', dose.sets, dose.perSide),
        hasWeight: true,
      }
    case 'hold':
      return {
        legend: 'Seconds held',
        fields: sideLabels('Hold', dose.holds, dose.perSide),
        hasWeight: true,
      }
    case 'duration':
      return {
        legend: 'Duration',
        fields: [{ label: 'Minutes', inputMode: 'decimal' }],
        hasWeight: false,
      }
    case 'intervals':
    case 'circuit':
      return {
        legend: 'Rounds completed',
        fields: [{ label: `Out of ${dose.rounds}`, inputMode: 'numeric' }],
        hasWeight: false,
      }
  }
}

/** The planned numbers, one per field: the low end of the rep range, the hold, etc. */
function plannedValues(dose: Dose): number[] {
  const count = checkInFieldGroup(dose).fields.length
  switch (dose.kind) {
    case 'sets':
      return Array<number>(count).fill(dose.repsMin)
    case 'hold':
      return Array<number>(count).fill(dose.holdSec)
    case 'duration':
      return [dose.minutes]
    case 'intervals':
    case 'circuit':
      return [dose.rounds]
  }
}

export function actualValues(actual: CheckInActual): readonly number[] {
  switch (actual.kind) {
    case 'sets':
      return actual.reps
    case 'hold':
      return actual.holdSec
    case 'duration':
      return [actual.minutes]
    case 'intervals':
    case 'circuit':
      return [actual.rounds]
  }
}

/**
 * The draft an item starts from: the saved result when there is one (its numbers
 * where the saved actual is the item's own kind), else the plan with no result
 * chosen. Fields the saved actual lacks fall back to the plan; extras are dropped.
 */
export function initialItemDraft(item: SessionItem, saved: CheckInResult | undefined): ItemDraft {
  const planned = plannedValues(item.dose)
  const actual = saved?.actual?.kind === item.dose.kind ? saved.actual : undefined
  const savedValues = actual === undefined ? [] : actualValues(actual)
  const plannedWeight = item.dose.kind === 'sets' ? (item.dose.weight ?? '') : ''
  const savedWeight =
    actual?.kind === 'sets' || actual?.kind === 'hold' ? (actual.weight ?? '') : undefined
  return {
    status: saved?.status ?? null,
    values: planned.map((value, i) => boxText(savedValues[i] ?? value)),
    weight: savedWeight ?? plannedWeight,
    note: saved?.note ?? '',
  }
}

/** True when a saved result is what this form would send for the item today. */
function matchesItem(item: SessionItem, result: CheckInResult): boolean {
  if (result.status === 'skipped') return result.actual === undefined
  const actual = result.actual
  if (actual?.kind !== item.dose.kind) return false
  return actualValues(actual).length === checkInFieldGroup(item.dose).fields.length
}

/**
 * True when the saved results still fit the CURRENT route: one result per item
 * and none for an item the route lacks, each skipped with no numbers or in the
 * item's own kind with one value per field. A plan edited since the save (a
 * set added, a dose kind changed) makes this false, so the form never shows
 * "Saved" for a draft that a save would change.
 */
export function matchesSavedResults(
  items: readonly SessionItem[],
  results: CheckInResults,
): boolean {
  if (results.length !== items.length) return false
  return items.every((item) => {
    const result = results.find((r) => r.itemId === item.id)
    return result !== undefined && matchesItem(item, result)
  })
}

/** A finished timer marks its item Done — never over the user's own choice. */
export function markDoneIfUnset(draft: ItemDraft): ItemDraft {
  return draft.status === null ? { ...draft, status: 'done' } : draft
}

/** Digits with a mark or a space around them: "7.5", ",5", "1,000", "30,". */
const MARKED_NUMBER = /^[.,]?\d[\d\s.,']*$/
const NOT_WHOLE = 'Enter a whole number in each field'

/** Text that is no number: its own refusal, or none when the form's general one fits. */
interface UnreadValue {
  readonly error?: string
}

/** One typed field: a whole number, or what `parseTypedNumber` reads where decimals fit. */
function parseValue(field: CheckInField, typed: string): number | UnreadValue {
  const text = typed.trim()
  if (field.inputMode === 'numeric') {
    if (WHOLE_NUMBER.test(text)) return Number(text)
    return MARKED_NUMBER.test(text) ? { error: NOT_WHOLE } : {}
  }
  if (TRAILING_MARK.test(text)) return {}
  const parsed = parseTypedNumber(text)
  if ('value' in parsed) return parsed.value < 0 ? {} : parsed.value
  return parsed.error === NOT_A_NUMBER ? {} : parsed
}

/** An item's numbers, or its refusal when the typed text has one of its own. */
function parseValues(dose: Dose, values: readonly string[]): number[] | UnreadValue {
  const numbers: number[] = []
  for (const [i, field] of checkInFieldGroup(dose).fields.entries()) {
    const value = parseValue(field, values[i] ?? '')
    if (typeof value !== 'number') return value
    numbers.push(value)
  }
  return numbers
}

export function toActual(dose: Dose, numbers: readonly number[], weight: string): CheckInActual {
  switch (dose.kind) {
    case 'sets':
      return weight === ''
        ? { kind: 'sets', reps: [...numbers] }
        : { kind: 'sets', reps: [...numbers], weight }
    case 'hold':
      return weight === ''
        ? { kind: 'hold', holdSec: [...numbers] }
        : { kind: 'hold', holdSec: [...numbers], weight }
    case 'duration':
      return { kind: 'duration', minutes: numbers[0]! }
    case 'intervals':
      return { kind: 'intervals', rounds: numbers[0]! }
    case 'circuit':
      return { kind: 'circuit', rounds: numbers[0]! }
  }
}

/**
 * Turns the route's drafts (index-aligned with `items`) into `CheckInResults`,
 * or the first problem as a sentence for the form. Every item needs a result;
 * a skipped item records no numbers.
 */
export function buildCheckInResults(
  items: readonly SessionItem[],
  drafts: readonly ItemDraft[],
): BuildCheckInResult {
  const results: CheckInResult[] = []
  for (const [i, item] of items.entries()) {
    const draft = drafts[i]!
    if (draft.status === null) {
      return { error: `Choose Done, Partly or Skipped for ${item.name}.`, itemId: item.id }
    }
    const note = draft.note.trim()
    const noteField = note === '' ? {} : { note }
    if (draft.status === 'skipped') {
      results.push({ itemId: item.id, status: draft.status, ...noteField })
      continue
    }
    const numbers = parseValues(item.dose, draft.values)
    if (!Array.isArray(numbers)) {
      const reason = numbers.error ?? 'Enter a number of 0 or more in each field'
      return {
        error: `${reason} for ${item.name}.`,
        itemId: item.id,
      }
    }
    const actual = toActual(item.dose, numbers, draft.weight.trim())
    results.push({ itemId: item.id, status: draft.status, actual, ...noteField })
  }
  const parsed = checkInResultsSchema.safeParse(results)
  return parsed.success ? { results: parsed.data } : { error: OUT_OF_RANGE_ERROR }
}
