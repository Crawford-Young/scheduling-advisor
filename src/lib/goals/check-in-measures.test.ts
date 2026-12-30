import { describe, expect, it } from 'vitest'
import type { CheckInPromptMeasure } from '@/server/queries/goals'
import { DEFAULT_UNIT_PREFS, KG_PER_LB, KM_PER_MILE, type UnitPrefs } from '@/lib/units'
import {
  BLANK_MEASURE_DRAFT,
  changedMeasureEntries,
  checkInMeasureFields,
  measureDraftsDirty,
  measureFieldLabel,
  type CheckInMeasureField,
  type MeasureDraft,
} from './check-in-measures'

const IMPERIAL: UnitPrefs = { massUnit: 'lb', distanceUnit: 'mi' }

function prompt(overrides: Partial<CheckInPromptMeasure> = {}): CheckInPromptMeasure {
  return {
    id: 'm-distance',
    name: 'Run distance',
    dimension: 'distance',
    freeUnit: null,
    saved: null,
    ...overrides,
  }
}

const DISTANCE = prompt()
const WEIGHT = prompt({ id: 'm-weight', name: 'Body weight', dimension: 'mass' })
const SLEEP = prompt({ id: 'm-sleep', name: 'Sleep', dimension: 'duration' })
const PAGES = prompt({ id: 'm-pages', name: 'Pages read', dimension: 'free', freeUnit: 'pages' })
const PUSHUPS = prompt({ id: 'm-count', name: 'Push-ups', dimension: 'count' })
const STRETCHED = prompt({ id: 'm-done', name: 'Stretched', dimension: 'done' })

function draft(overrides: Partial<MeasureDraft>): MeasureDraft {
  return { ...BLANK_MEASURE_DRAFT, ...overrides }
}

function only(fields: readonly CheckInMeasureField[]): CheckInMeasureField {
  expect(fields).toHaveLength(1)
  return fields[0]!
}

describe('checkInMeasureFields', () => {
  it('names the input unit from the viewer prefs for mass and distance only', () => {
    const fields = checkInMeasureFields([DISTANCE, WEIGHT, SLEEP, PAGES], IMPERIAL)
    expect(fields.map((f) => f.inputUnit)).toEqual(['mi', 'lb', null, null])
    const metric = checkInMeasureFields([DISTANCE, WEIGHT], DEFAULT_UNIT_PREFS)
    expect(metric.map((f) => f.inputUnit)).toEqual(['km', 'kg'])
  })

  it('keeps the prompt order and identity', () => {
    const fields = checkInMeasureFields([PAGES, DISTANCE], DEFAULT_UNIT_PREFS)
    expect(
      fields.map(({ id, name, dimension, freeUnit }) => ({ id, name, dimension, freeUnit })),
    ).toEqual([
      { id: 'm-pages', name: 'Pages read', dimension: 'free', freeUnit: 'pages' },
      { id: 'm-distance', name: 'Run distance', dimension: 'distance', freeUnit: null },
    ])
  })

  it('starts blank before this check-in logged a value', () => {
    const fields = checkInMeasureFields([DISTANCE, SLEEP, STRETCHED], DEFAULT_UNIT_PREFS)
    expect(fields.map((f) => f.initial)).toEqual([
      BLANK_MEASURE_DRAFT,
      BLANK_MEASURE_DRAFT,
      BLANK_MEASURE_DRAFT,
    ])
  })

  it('pre-fills a saved distance in the viewer unit, rounded for display', () => {
    const saved = 8 * KM_PER_MILE
    expect(only(checkInMeasureFields([prompt({ saved })], IMPERIAL)).initial).toEqual(
      draft({ amount: '8' }),
    )
    expect(
      only(checkInMeasureFields([prompt({ saved: 8.123 })], DEFAULT_UNIT_PREFS)).initial,
    ).toEqual(draft({ amount: '8.12' }))
  })

  it('pre-fills a saved weight in pounds with one decimal', () => {
    const saved = 165 * KG_PER_LB
    const field = only(checkInMeasureFields([{ ...WEIGHT, saved }], IMPERIAL))
    expect(field.initial).toEqual(draft({ amount: '165' }))
  })

  it('pre-fills a saved duration as whole hours and minutes', () => {
    expect(
      only(checkInMeasureFields([{ ...SLEEP, saved: 450 }], DEFAULT_UNIT_PREFS)).initial,
    ).toEqual(draft({ hours: '7', minutes: '30' }))
    expect(
      only(checkInMeasureFields([{ ...SLEEP, saved: 42.4 }], DEFAULT_UNIT_PREFS)).initial,
    ).toEqual(draft({ hours: '0', minutes: '42' }))
  })

  it('pre-fills a saved done as Done or Not done', () => {
    expect(
      only(checkInMeasureFields([{ ...STRETCHED, saved: 1 }], DEFAULT_UNIT_PREFS)).initial,
    ).toEqual(draft({ done: '1' }))
    expect(
      only(checkInMeasureFields([{ ...STRETCHED, saved: 0 }], DEFAULT_UNIT_PREFS)).initial,
    ).toEqual(draft({ done: '0' }))
  })

  it('pre-fills a count and a free number as written', () => {
    const fields = checkInMeasureFields(
      [
        { ...PUSHUPS, saved: 40 },
        { ...PAGES, saved: 12.5 },
      ],
      DEFAULT_UNIT_PREFS,
    )
    expect(fields.map((f) => f.initial.amount)).toEqual(['40', '12.5'])
  })
})

describe('measureFieldLabel', () => {
  it('names the unit a value is typed in', () => {
    const [distance, weight, pages, count, sleep, done] = checkInMeasureFields(
      [DISTANCE, WEIGHT, PAGES, PUSHUPS, SLEEP, STRETCHED],
      IMPERIAL,
    )
    expect(measureFieldLabel(distance!)).toBe('Run distance (mi)')
    expect(measureFieldLabel(weight!)).toBe('Body weight (lb)')
    expect(measureFieldLabel(pages!)).toBe('Pages read (pages)')
    expect(measureFieldLabel(count!)).toBe('Push-ups')
    expect(measureFieldLabel(sleep!)).toBe('Sleep')
    expect(measureFieldLabel(done!)).toBe('Stretched')
  })
})

describe('changedMeasureEntries', () => {
  const fields = checkInMeasureFields(
    [DISTANCE, WEIGHT, SLEEP, PAGES, PUSHUPS, STRETCHED],
    IMPERIAL,
  )

  it('sends nothing for untouched or blank fields', () => {
    expect(changedMeasureEntries(fields, {}, {})).toEqual({ entries: [] })
    expect(changedMeasureEntries(fields, { 'm-distance': BLANK_MEASURE_DRAFT }, {})).toEqual({
      entries: [],
    })
  })

  it('sends each typed value with the unit it was typed in', () => {
    const result = changedMeasureEntries(
      fields,
      {
        'm-distance': draft({ amount: '5' }),
        'm-weight': draft({ amount: '165.5' }),
        'm-sleep': draft({ hours: '7', minutes: '' }),
        'm-pages': draft({ amount: '12.5' }),
        'm-count': draft({ amount: '0' }),
        'm-done': draft({ done: '0' }),
      },
      {},
    )
    expect(result).toEqual({
      entries: [
        { measureId: 'm-distance', value: 5, unit: 'mi' },
        { measureId: 'm-weight', value: 165.5, unit: 'lb' },
        { measureId: 'm-sleep', value: 420 },
        { measureId: 'm-pages', value: 12.5 },
        { measureId: 'm-count', value: 0 },
        { measureId: 'm-done', value: 0 },
      ],
    })
  })

  it('reads hours or minutes alone as a duration', () => {
    const result = changedMeasureEntries(fields, { 'm-sleep': draft({ minutes: '95' }) }, {})
    expect(result).toEqual({ entries: [{ measureId: 'm-sleep', value: 95 }] })
  })

  it('skips a value equal to the one saved, and sends one that differs', () => {
    const saved = { 'm-distance': draft({ amount: '5' }), 'm-sleep': draft({ hours: '1' }) }
    expect(
      changedMeasureEntries(
        fields,
        { 'm-distance': draft({ amount: '5.0' }), 'm-sleep': draft({ minutes: '60' }) },
        saved,
      ),
    ).toEqual({ entries: [] })
    expect(changedMeasureEntries(fields, { 'm-distance': draft({ amount: '6' }) }, saved)).toEqual({
      entries: [{ measureId: 'm-distance', value: 6, unit: 'mi' }],
    })
  })

  it('compares against the pre-filled value when nothing was saved here', () => {
    const prefilled = checkInMeasureFields([{ ...DISTANCE, saved: 8 }], DEFAULT_UNIT_PREFS)
    expect(changedMeasureEntries(prefilled, {}, {})).toEqual({ entries: [] })
    expect(changedMeasureEntries(prefilled, { 'm-distance': draft({ amount: '8' }) }, {})).toEqual({
      entries: [],
    })
    expect(changedMeasureEntries(prefilled, { 'm-distance': draft({ amount: '9' }) }, {})).toEqual({
      entries: [{ measureId: 'm-distance', value: 9, unit: 'km' }],
    })
  })

  it('ignores emptying a pre-filled field (the entry stays; the goal page deletes it)', () => {
    const prefilled = checkInMeasureFields([{ ...DISTANCE, saved: 8 }], DEFAULT_UNIT_PREFS)
    expect(changedMeasureEntries(prefilled, { 'm-distance': BLANK_MEASURE_DRAFT }, {})).toEqual({
      entries: [],
    })
  })

  it('refuses a negative value, naming the measure', () => {
    expect(changedMeasureEntries(fields, { 'm-distance': draft({ amount: '-1' }) }, {})).toEqual({
      error: 'Enter zero or more for Run distance',
      measureId: 'm-distance',
    })
    expect(
      changedMeasureEntries(fields, { 'm-sleep': draft({ hours: '1', minutes: '-5' }) }, {}),
    ).toEqual({ error: 'Enter zero or more for Sleep', measureId: 'm-sleep' })
  })
})

describe('changedMeasureEntries — refusals named for the measure (#249)', () => {
  const fields = checkInMeasureFields(
    [DISTANCE, WEIGHT, SLEEP, PAGES, PUSHUPS, STRETCHED],
    IMPERIAL,
  )

  it('refuses a value of 1,000,000 or more on the client, not with a retry', () => {
    expect(changedMeasureEntries(fields, { 'm-pages': draft({ amount: '1000000' }) }, {})).toEqual({
      error: 'Enter less than 1,000,000 for Pages read',
      measureId: 'm-pages',
    })
    expect(changedMeasureEntries(fields, { 'm-sleep': draft({ hours: '20000' }) }, {})).toEqual({
      error: 'Enter a shorter time for Sleep',
      measureId: 'm-sleep',
    })
  })

  it('refuses a value that is out of range once converted, as the server would', () => {
    // 700,000 mi is over 1,000,000 km, the stored unit.
    expect(
      changedMeasureEntries(fields, { 'm-distance': draft({ amount: '700000' }) }, {}),
    ).toEqual({ error: 'Value out of range for Run distance', measureId: 'm-distance' })
  })

  it('refuses a fractional count, naming the measure', () => {
    expect(changedMeasureEntries(fields, { 'm-count': draft({ amount: '2.5' }) }, {})).toEqual({
      error: 'Enter a whole number for Push-ups',
      measureId: 'm-count',
    })
  })

  it('words a typed value that is not a number as one, not as a negative', () => {
    expect(changedMeasureEntries(fields, { 'm-pages': draft({ amount: 'abc' }) }, {})).toEqual({
      error: 'Enter a number for Pages read',
      measureId: 'm-pages',
    })
    expect(changedMeasureEntries(fields, { 'm-sleep': draft({ hours: 'x' }) }, {})).toEqual({
      error: 'Enter a number for Sleep',
      measureId: 'm-sleep',
    })
  })

  it('reads a decimal comma as a decimal point', () => {
    expect(
      changedMeasureEntries(
        fields,
        { 'm-weight': draft({ amount: '82,5' }), 'm-sleep': draft({ hours: '1,5' }) },
        {},
      ),
    ).toEqual({
      entries: [
        { measureId: 'm-weight', value: 82.5, unit: 'lb' },
        { measureId: 'm-sleep', value: 90 },
      ],
    })
  })

  it('refuses a number that reads two ways, naming the measure', () => {
    expect(changedMeasureEntries(fields, { 'm-pages': draft({ amount: '1,000' }) }, {})).toEqual({
      error: 'Write 1000 or 1 instead of 1,000 for Pages read',
      measureId: 'm-pages',
    })
  })

  it('takes a field of spaces as blank', () => {
    expect(
      changedMeasureEntries(
        fields,
        { 'm-pages': draft({ amount: ' ' }), 'm-sleep': draft({ hours: ' ', minutes: '5' }) },
        {},
      ),
    ).toEqual({ entries: [{ measureId: 'm-sleep', value: 5 }] })
  })

  it('is dirty while a field holds unreadable text', () => {
    expect(measureDraftsDirty(fields, { 'm-pages': draft({ amount: 'abc' }) }, {})).toBe(true)
  })
})

describe('measureDraftsDirty', () => {
  const fields = checkInMeasureFields([DISTANCE, STRETCHED], DEFAULT_UNIT_PREFS)

  it('is clean when nothing new would be sent', () => {
    expect(measureDraftsDirty(fields, {}, {})).toBe(false)
    expect(measureDraftsDirty(fields, { 'm-done': BLANK_MEASURE_DRAFT }, {})).toBe(false)
    const saved = { 'm-done': draft({ done: '1' }) }
    expect(measureDraftsDirty(fields, { 'm-done': draft({ done: '1' }) }, saved)).toBe(false)
  })

  it('is dirty for a new value, and for a refused one', () => {
    expect(measureDraftsDirty(fields, { 'm-done': draft({ done: '1' }) }, {})).toBe(true)
    expect(measureDraftsDirty(fields, { 'm-distance': draft({ amount: '-2' }) }, {})).toBe(true)
  })
})
