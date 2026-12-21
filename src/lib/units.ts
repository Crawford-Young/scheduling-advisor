import type { MEASURE_DIMENSIONS } from '@/db/schema'

// Goal measure units (cybond-specs#39). Pure: values are STORED canonical
// (kg, km, minutes, count, a free number, done 0/1) at full float precision;
// only display rounds. Comparisons stay canonical (src/lib/goals/status.ts).

export type MeasureDimension = (typeof MEASURE_DIMENSIONS)[number]
export type MassUnit = 'kg' | 'lb'
export type DistanceUnit = 'km' | 'mi'

export interface UnitPrefs {
  readonly massUnit: MassUnit
  readonly distanceUnit: DistanceUnit
}

/** Exact by definition (international yard and pound, 1959). */
export const KG_PER_LB = 0.45359237
export const KM_PER_MILE = 1.609344

export const DEFAULT_UNIT_PREFS: UnitPrefs = { massUnit: 'kg', distanceUnit: 'km' }
/** The units values are stored in. Not a preference: never changes with DEFAULT_UNIT_PREFS. */
export const CANONICAL_UNITS: UnitPrefs = { massUnit: 'kg', distanceUnit: 'km' }

const MINUTES_PER_HOUR = 60
const MASS_DECIMALS = 1
const DISTANCE_DECIMALS = 2
const FREE_DECIMALS = 2
const DONE_THRESHOLD = 0.5

export function isMassUnit(value: string): value is MassUnit {
  return value === 'kg' || value === 'lb'
}

export function isDistanceUnit(value: string): value is DistanceUnit {
  return value === 'km' || value === 'mi'
}

/** How many canonical units one user unit is worth (1 for unconverted dimensions). */
function factor(dimension: MeasureDimension, prefs: UnitPrefs): number {
  if (dimension === 'mass' && prefs.massUnit === 'lb') return KG_PER_LB
  if (dimension === 'distance' && prefs.distanceUnit === 'mi') return KM_PER_MILE
  return 1
}

/** A value typed in the user's unit, as stored. */
export function toCanonical(dimension: MeasureDimension, value: number, prefs: UnitPrefs): number {
  return value * factor(dimension, prefs)
}

/** A stored value in the user's unit, unrounded. */
export function fromCanonical(
  dimension: MeasureDimension,
  value: number,
  prefs: UnitPrefs,
): number {
  return value / factor(dimension, prefs)
}

function decimalsFor(dimension: MeasureDimension): number {
  if (dimension === 'mass') return MASS_DECIMALS
  if (dimension === 'distance') return DISTANCE_DECIMALS
  if (dimension === 'free') return FREE_DECIMALS
  return 0
}

/** A display-unit value rounded to its dimension's display precision. */
export function roundForDisplay(dimension: MeasureDimension, value: number): number {
  const scale = 10 ** decimalsFor(dimension)
  return Math.round(value * scale) / scale
}

/** "42 min", "7 h", "7 h 30 min" (whole minutes). */
export function formatDuration(minutes: number): string {
  const total = Math.round(minutes)
  const hours = Math.floor(total / MINUTES_PER_HOUR)
  const rest = total % MINUTES_PER_HOUR
  if (hours === 0) return `${rest} min`
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/** The unit word shown after a value ('' when the number stands alone). */
export function unitLabel(
  dimension: MeasureDimension,
  prefs: UnitPrefs,
  freeUnit: string | null,
): string {
  if (dimension === 'mass') return prefs.massUnit
  if (dimension === 'distance') return prefs.distanceUnit
  if (dimension === 'duration') return 'min'
  if (dimension === 'free') return freeUnit ?? ''
  return ''
}

/** A stored value as the user reads it: "79.4 kg", "11.18 mi", "7 h 30 min", "Done". */
export function formatMeasureValue(
  dimension: MeasureDimension,
  canonical: number,
  prefs: UnitPrefs,
  freeUnit: string | null,
): string {
  if (dimension === 'done') return canonical >= DONE_THRESHOLD ? 'Done' : 'Not done'
  if (dimension === 'duration') return formatDuration(canonical)
  const shown = fromCanonical(dimension, canonical, prefs)
  // Mass keeps its one decimal ("80.0 kg"); the others drop trailing zeros.
  const number =
    dimension === 'mass' ? shown.toFixed(MASS_DECIMALS) : String(roundForDisplay(dimension, shown))
  const label = unitLabel(dimension, prefs, freeUnit)
  return label === '' ? number : `${number} ${label}`
}
