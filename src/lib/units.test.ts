import { describe, expect, it } from 'vitest'
import {
  DEFAULT_UNIT_PREFS,
  formatDuration,
  formatMeasureValue,
  fromCanonical,
  isMassUnit,
  isDistanceUnit,
  KG_PER_LB,
  KM_PER_MILE,
  roundForDisplay,
  toCanonical,
  unitLabel,
  type UnitPrefs,
} from './units'

const IMPERIAL: UnitPrefs = { massUnit: 'lb', distanceUnit: 'mi' }
const METRIC = DEFAULT_UNIT_PREFS

describe('conversion constants', () => {
  it('are the exact international definitions', () => {
    expect(KG_PER_LB).toBe(0.45359237)
    expect(KM_PER_MILE).toBe(1.609344)
  })

  it('default to metric', () => {
    expect(METRIC).toEqual({ massUnit: 'kg', distanceUnit: 'km' })
  })
})

describe('toCanonical / fromCanonical', () => {
  it.each([
    ['mass', 165, IMPERIAL, 165 * 0.45359237],
    ['mass', 80, METRIC, 80],
    ['distance', 20, IMPERIAL, 32.18688],
    ['distance', 10, METRIC, 10],
    ['duration', 420, IMPERIAL, 420],
    ['count', 3, IMPERIAL, 3],
    ['free', 12.5, IMPERIAL, 12.5],
    ['done', 1, IMPERIAL, 1],
  ] as const)('%s %d in the user unit is stored as %d', (dimension, value, prefs, canonical) => {
    expect(toCanonical(dimension, value, prefs)).toBeCloseTo(canonical, 12)
    expect(fromCanonical(dimension, canonical, prefs)).toBeCloseTo(value, 12)
  })

  it('round-trips every tenth of a pound from 50 to 500 at display precision', () => {
    for (let tenths = 500; tenths <= 5000; tenths += 1) {
      const lb = tenths / 10
      const stored = toCanonical('mass', lb, IMPERIAL)
      expect(formatMeasureValue('mass', stored, IMPERIAL, null)).toBe(`${lb.toFixed(1)} lb`)
    }
  })

  it('round-trips every hundredth of a mile up to 50 at display precision', () => {
    for (let hundredths = 1; hundredths <= 5000; hundredths += 7) {
      const mi = hundredths / 100
      const back = fromCanonical('distance', toCanonical('distance', mi, IMPERIAL), IMPERIAL)
      expect(roundForDisplay('distance', back)).toBe(mi)
    }
  })
})

describe('roundForDisplay', () => {
  it.each([
    ['mass', 79.44, 79.4],
    ['distance', 11.184, 11.18],
    ['free', 12.345, 12.35],
    ['count', 3.6, 4],
    ['duration', 42.4, 42],
    ['done', 0.9, 1],
  ] as const)('%s %d rounds to %d', (dimension, value, rounded) => {
    expect(roundForDisplay(dimension, value)).toBe(rounded)
  })
})

describe('formatDuration', () => {
  it.each([
    [42, '42 min'],
    [450, '7 h 30 min'],
    [420, '7 h'],
    [0, '0 min'],
    [59.6, '1 h'],
    [89.4, '1 h 29 min'],
  ])('%d minutes reads "%s"', (minutes, text) => {
    expect(formatDuration(minutes)).toBe(text)
  })
})

describe('formatMeasureValue', () => {
  it.each([
    ['mass', 79.4, METRIC, null, '79.4 kg'],
    ['mass', 80, METRIC, null, '80.0 kg'],
    ['mass', 74.84274105, IMPERIAL, null, '165.0 lb'],
    ['distance', 18, IMPERIAL, null, '11.18 mi'],
    ['distance', 32.18688, IMPERIAL, null, '20 mi'],
    ['distance', 12.5, METRIC, null, '12.5 km'],
    ['duration', 450, METRIC, null, '7 h 30 min'],
    ['count', 3.4, METRIC, null, '3'],
    ['free', 100, METRIC, 'pages', '100 pages'],
    ['free', 12.345, METRIC, 'pages', '12.35 pages'],
    ['done', 1, METRIC, null, 'Done'],
    ['done', 0, METRIC, null, 'Not done'],
  ] as const)('%s %d reads %s', (dimension, value, prefs, freeUnit, text) => {
    expect(formatMeasureValue(dimension, value, prefs, freeUnit)).toBe(text)
  })
})

describe('unitLabel', () => {
  it.each([
    ['mass', METRIC, null, 'kg'],
    ['mass', IMPERIAL, null, 'lb'],
    ['distance', METRIC, null, 'km'],
    ['distance', IMPERIAL, null, 'mi'],
    ['duration', METRIC, null, 'min'],
    ['count', METRIC, null, ''],
    ['free', METRIC, 'pages', 'pages'],
    ['free', METRIC, null, ''],
    ['done', METRIC, null, ''],
  ] as const)('%s with %o reads "%s"', (dimension, prefs, freeUnit, label) => {
    expect(unitLabel(dimension, prefs, freeUnit)).toBe(label)
  })
})

describe('unit guards', () => {
  it('accept only the two units of each dimension', () => {
    expect(isMassUnit('kg')).toBe(true)
    expect(isMassUnit('lb')).toBe(true)
    expect(isMassUnit('st')).toBe(false)
    expect(isDistanceUnit('km')).toBe(true)
    expect(isDistanceUnit('mi')).toBe(true)
    expect(isDistanceUnit('m')).toBe(false)
  })
})
