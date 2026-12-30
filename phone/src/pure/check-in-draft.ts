// The check-in draft, the web's (src/lib/check-in-draft.ts): which fields each dose asks for, how
// they prefill (from the plan, or from a saved check-in), and how a draft becomes the results
// sent to the server. The limits are the server's, checked by hand.

import type { Dose, ItemActual, ItemResult, ItemStatus, PlanItem } from './types'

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
  readonly status: ItemStatus | null
  /** Index-aligned with `checkInFieldGroup(dose).fields`. */
  readonly values: readonly string[]
  readonly weight: string
  readonly note: string
}

interface CheckInBuilt {
  readonly results: readonly ItemResult[]
}
interface CheckInDraftError {
  readonly error: string
  /** Names the item at fault, when the problem is one item's. */
  readonly itemId?: string
}
export type BuildCheckInResult = CheckInBuilt | CheckInDraftError

const WHOLE_NUMBER = /^\d+$/
/** Also with the point first or last: ".5" and "5.". */
const DECIMAL_NUMBER = /^(\d+\.?\d*|\.\d+)$/
const TENTHS = 10
const OUT_OF_RANGE_ERROR = 'Some numbers are too large to save.'
// The server refuses a check-in with no results, in these words.
const NOTHING_ERROR = 'Nothing to check in'

// The server's limits (src/lib/schemas/session-plan.ts).
const MAX_REPS = 500
const MAX_HOLD_SEC = 3600
const MAX_MINUTES = 1440
const MAX_ROUNDS = 100
const MAX_WEIGHT_LENGTH = 50
const MAX_NOTE_LENGTH = 500
const FIRST_SURROGATE = 0xd800
const LAST_SURROGATE = 0xdfff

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
      // Can be a long fraction, which nobody would type: one decimal at most.
      return [Math.round(dose.minutes * TENTHS) / TENTHS]
    case 'intervals':
    case 'circuit':
      return [dose.rounds]
  }
}

function actualValues(actual: ItemActual): readonly number[] {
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
export function initialItemDraft(item: PlanItem, saved: ItemResult | undefined): ItemDraft {
  const planned = plannedValues(item.dose)
  const actual = saved?.actual?.kind === item.dose.kind ? saved.actual : undefined
  const savedValues = actual === undefined ? [] : actualValues(actual)
  const plannedWeight = item.dose.kind === 'sets' ? (item.dose.weight ?? '') : ''
  const savedWeight =
    actual?.kind === 'sets' || actual?.kind === 'hold' ? (actual.weight ?? '') : undefined
  return {
    status: saved?.status ?? null,
    values: planned.map((value, i) => String(savedValues[i] ?? value)),
    weight: savedWeight ?? plannedWeight,
    note: saved?.note ?? '',
  }
}

/** True when a saved result is what this form would send for the item today. */
function matchesItem(item: PlanItem, result: ItemResult): boolean {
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
  items: readonly PlanItem[],
  results: readonly ItemResult[],
): boolean {
  if (results.length !== items.length) return false
  return items.every((item) => {
    const result = results.find((r) => r.itemId === item.id)
    return result !== undefined && matchesItem(item, result)
  })
}

/** The whole-session answer: every item done, or every item skipped. */
export function applyWholeStatus(
  drafts: readonly ItemDraft[],
  status: Extract<ItemStatus, 'done' | 'skipped'>,
): ItemDraft[] {
  return drafts.map((draft) => ({ ...draft, status }))
}

/** A finished timer marks its item Done — never over the user's own choice. */
export function markDoneIfUnset(draft: ItemDraft): ItemDraft {
  return draft.status === null ? { ...draft, status: 'done' } : draft
}

function parseValues(dose: Dose, values: readonly string[]): number[] | null {
  const fields = checkInFieldGroup(dose).fields
  const numbers: number[] = []
  for (const [i, field] of fields.entries()) {
    const text = (values[i] ?? '').trim()
    const pattern = field.inputMode === 'decimal' ? DECIMAL_NUMBER : WHOLE_NUMBER
    if (!pattern.test(text)) return null
    numbers.push(Number(text))
  }
  return numbers
}

function toActual(dose: Dose, numbers: readonly number[], weight: string): ItemActual {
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

function maxValue(kind: Dose['kind']): number {
  switch (kind) {
    case 'sets':
      return MAX_REPS
    case 'hold':
      return MAX_HOLD_SEC
    case 'duration':
      return MAX_MINUTES
    case 'intervals':
    case 'circuit':
      return MAX_ROUNDS
  }
}

/** Whether the numbers of one result are within what the server takes. */
function fitsLimits({ actual }: ItemResult): boolean {
  if (actual === undefined) return true
  const max = maxValue(actual.kind)
  return actualValues(actual).every((value) => value <= max)
}

/** A character the server refuses: U+0000, or half of a surrogate pair on its own. */
function isRefused(character: string): boolean {
  // Iterating a string keeps a whole pair together, so a surrogate code here is a lone one.
  const code = character.codePointAt(0)!
  return code === 0 || (code >= FIRST_SURROGATE && code <= LAST_SURROGATE)
}

/**
 * Typed text as the server will take it: refused characters removed, trimmed, and cut to
 * `maxLength` UTF-16 units without splitting a surrogate pair.
 */
export function cleanText(value: string, maxLength: number): string {
  let text = ''
  const kept = Array.from(value).filter((character) => !isRefused(character))
  for (const character of kept.join('').trim()) {
    if (text.length + character.length > maxLength) break
    text += character
  }
  return text
}

/**
 * Turns the route's drafts (index-aligned with `items`) into results,
 * or the first problem as a sentence for the form. Every item needs a result;
 * a skipped item records no numbers.
 */
export function buildCheckInResults(
  items: readonly PlanItem[],
  drafts: readonly ItemDraft[],
): BuildCheckInResult {
  if (items.length === 0) return { error: NOTHING_ERROR }
  const results: ItemResult[] = []
  for (const [i, item] of items.entries()) {
    const draft = drafts[i]!
    if (draft.status === null) {
      return { error: `Choose Done, Partly or Skipped for ${item.name}.`, itemId: item.id }
    }
    const note = cleanText(draft.note, MAX_NOTE_LENGTH)
    const noteField = note === '' ? {} : { note }
    if (draft.status === 'skipped') {
      results.push({ itemId: item.id, status: draft.status, ...noteField })
      continue
    }
    const numbers = parseValues(item.dose, draft.values)
    if (numbers === null) {
      return {
        error: `Enter a number of 0 or more in each field for ${item.name}.`,
        itemId: item.id,
      }
    }
    const actual = toActual(item.dose, numbers, cleanText(draft.weight, MAX_WEIGHT_LENGTH))
    results.push({ itemId: item.id, status: draft.status, actual, ...noteField })
  }
  return results.every(fitsLimits) ? { results } : { error: OUT_OF_RANGE_ERROR }
}
