import { describe, expect, it } from 'vitest'
import { createGoalSchema } from '@/lib/schemas/goals'
import { DEFAULT_UNIT_PREFS, KG_PER_LB, KM_PER_MILE, type UnitPrefs } from '@/lib/units'
import {
  NEW_MEASURE,
  actionErrorText,
  buildGoalInput,
  draftMeasure,
  draftUnit,
  newTargetDraft,
  readsEachEntry,
  takesDueDate,
  type ExistingMeasure,
  type TargetDraft,
} from './builder'

const IMPERIAL: UnitPrefs = { massUnit: 'lb', distanceUnit: 'mi' }
const RUNS: ExistingMeasure = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Distance',
  dimension: 'distance',
  freeUnit: null,
}
const NEW_ID = '44444444-4444-4444-8444-444444444444'
const newId = (): string => NEW_ID

function draft(overrides: Partial<TargetDraft>): TargetDraft {
  return { ...newTargetDraft('a'), ...overrides }
}

describe('draft helpers', () => {
  it('a maintain target on each entry reads the latest; only reach and change take a due date', () => {
    expect(readsEachEntry({ kind: 'above', window: 'entry' })).toBe(true)
    expect(readsEachEntry({ kind: 'above', window: 'week' })).toBe(false)
    expect(readsEachEntry({ kind: 'reach', window: 'entry' })).toBe(false)
    expect(takesDueDate('change')).toBe(true)
    expect(takesDueDate('range')).toBe(false)
  })

  it('names the measure a draft reads, new or existing', () => {
    expect(draftMeasure(draft({ measure: RUNS.id }), [RUNS])).toBe(RUNS)
    expect(draftMeasure(draft({ measure: 'gone' }), [RUNS])).toBeNull()
    expect(
      draftMeasure(draft({ newName: ' Pages ', newDimension: 'free', newFreeUnit: ' pp ' }), []),
    ).toEqual({ id: NEW_MEASURE, name: 'Pages', dimension: 'free', freeUnit: 'pp' })
  })
})

describe('draftUnit', () => {
  it('names the unit numbers are typed in, and none for counts or an unknown measure', () => {
    expect(draftUnit(draft({ measure: RUNS.id }), [RUNS], IMPERIAL)).toBe('mi')
    expect(draftUnit(draft({ newDimension: 'free', newFreeUnit: 'pp' }), [], IMPERIAL)).toBe('pp')
    expect(draftUnit(draft({ aggregation: 'count' }), [], IMPERIAL)).toBe('')
    expect(draftUnit(draft({ measure: 'gone' }), [RUNS], IMPERIAL)).toBe('')
  })
})

describe('buildGoalInput', () => {
  it('a new weight measure reached in lb is sent canonical, with a valid createGoal shape', () => {
    const result = buildGoalInput(
      ' Get lighter ',
      [draft({ newName: 'Weight', comparator: 'lte', value: '170', dueOn: '2027-06-01' })],
      [],
      IMPERIAL,
      newId,
    )
    expect(result).toEqual({
      input: {
        title: 'Get lighter',
        kind: 'ongoing',
        measures: [{ id: NEW_ID, name: 'Weight', dimension: 'mass' }],
        targets: [
          {
            measureId: NEW_ID,
            label: 'Weight',
            kind: 'reach',
            window: 'entry',
            aggregation: 'latest',
            comparator: 'lte',
            value: 170 * KG_PER_LB,
            dueOn: '2027-06-01',
          },
        ],
      },
    })
    expect(createGoalSchema.safeParse((result as { input: unknown }).input).success).toBe(true)
  })

  it('a decrease is a negative change from a converted baseline', () => {
    const result = buildGoalInput(
      'Lose weight',
      [draft({ newName: 'Weight', kind: 'change', direction: 'down', value: '5', baseline: '82' })],
      [],
      DEFAULT_UNIT_PREFS,
      newId,
    )
    expect(result).toMatchObject({
      input: { targets: [{ kind: 'change', value: -5, baseline: 82 }] },
    })
    expect('input' in result && 'comparator' in (result.input.targets[0] ?? {})).toBe(false)
  })

  it('an increase stays positive; a weekly miles total on an existing measure converts', () => {
    const result = buildGoalInput(
      'Run',
      [
        draft({
          measure: RUNS.id,
          label: 'Long runs',
          kind: 'change',
          direction: 'up',
          value: '2',
          baseline: '3',
        }),
        draft({
          key: 'b',
          measure: RUNS.id,
          kind: 'above',
          window: 'week',
          aggregation: 'sum',
          value: '20',
        }),
      ],
      [RUNS],
      IMPERIAL,
      newId,
    )
    expect(result).toMatchObject({
      input: {
        measures: [],
        targets: [
          { label: 'Long runs', value: 2 * KM_PER_MILE, baseline: 3 * KM_PER_MILE },
          { label: 'Distance', aggregation: 'sum', value: 20 * KM_PER_MILE },
        ],
      },
    })
  })

  it('a range on each entry reads the latest; a count is never converted; free units pass', () => {
    const result = buildGoalInput(
      'Mix',
      [
        draft({
          newName: 'Weight',
          kind: 'range',
          window: 'entry',
          aggregation: 'avg',
          value: '150',
          valueHi: '160',
        }),
        draft({
          key: 'b',
          measure: RUNS.id,
          kind: 'above',
          window: 'week',
          aggregation: 'count',
          value: '3',
        }),
        draft({
          key: 'c',
          newName: 'Reading',
          newDimension: 'free',
          newFreeUnit: 'pages',
          kind: 'below',
          value: '9',
        }),
      ],
      [RUNS],
      IMPERIAL,
      newId,
    )
    expect(result).toMatchObject({
      input: {
        measures: [
          { name: 'Weight', dimension: 'mass' },
          { name: 'Reading', dimension: 'free', freeUnit: 'pages' },
        ],
        targets: [
          {
            kind: 'range',
            aggregation: 'latest',
            value: 150 * KG_PER_LB,
            valueHi: 160 * KG_PER_LB,
          },
          { aggregation: 'count', value: 3 },
          { kind: 'below', value: 9 },
        ],
      },
    })
  })

  it('collects every field error, keyed by draft', () => {
    const result = buildGoalInput(
      '  ',
      [
        draft({ value: 'abc' }),
        draft({
          key: 'b',
          newName: 'X',
          newDimension: 'free',
          kind: 'range',
          value: '5',
          valueHi: '4',
        }),
        draft({ key: 'c', newName: 'Y', kind: 'change', value: '0', baseline: '-1' }),
        draft({ key: 'd', measure: 'gone' }),
        draft({ key: 'e', newName: 'Z', kind: 'range', value: '1', valueHi: '' }),
      ],
      [],
      DEFAULT_UNIT_PREFS,
      newId,
    )
    expect(result).toEqual({
      errors: {
        title: 'Enter a title',
        'a.newName': 'Name the measure',
        'a.value': 'Enter a number',
        'b.newFreeUnit': 'Enter a unit, such as pages',
        'b.valueHi': 'Enter a high value above the low value',
        'c.value': 'Enter a change above 0',
        'c.baseline': 'Enter 0 or more',
        'd.measure': 'Choose a measure',
        'e.valueHi': 'Enter a number',
      },
    })
  })
})

describe('actionErrorText', () => {
  it('reads a string, a form error, the first field error, or falls back', () => {
    expect(actionErrorText('Unauthorized', 'x')).toBe('Unauthorized')
    expect(actionErrorText({ formErrors: ['Bad'], fieldErrors: {} }, 'x')).toBe('Bad')
    expect(actionErrorText({ formErrors: [], fieldErrors: { a: [], b: ['Too long'] } }, 'x')).toBe(
      'Too long',
    )
    expect(actionErrorText({}, 'x')).toBe('x')
    expect(actionErrorText(null, 'x')).toBe('x')
  })
})
