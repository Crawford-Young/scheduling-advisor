import { describe, expect, it } from 'vitest'
import {
  buildMeasureProposal,
  parseMeasureProposal,
  proposeMeasureEntryInputSchema,
  type ProposalMeasure,
} from '@/lib/chat/measure-proposal'
import { BACKFILL_ERROR, FUTURE_ENTRY_ERROR, MAX_MEASURE_VALUE } from '@/lib/schemas/goals'

const TODAY = '2027-02-15'
const MEASURE_ID = '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'

function measure(overrides: Partial<ProposalMeasure> = {}): ProposalMeasure {
  return { id: MEASURE_ID, name: 'Body weight', dimension: 'mass', freeUnit: null, ...overrides }
}

describe('proposeMeasureEntryInputSchema', () => {
  it('accepts a measure id, a value, a unit and a day', () => {
    const input = { measureId: MEASURE_ID, value: 79.4, unit: 'kg', date: '2027-02-14' }
    expect(proposeMeasureEntryInputSchema.parse(input)).toEqual(input)
  })

  it('needs neither a unit nor a day', () => {
    expect(
      proposeMeasureEntryInputSchema.safeParse({ measureId: MEASURE_ID, value: 3 }).success,
    ).toBe(true)
  })

  it.each([
    ['a user id', { measureId: MEASURE_ID, value: 1, userId: 'u2' }],
    ['a note', { measureId: MEASURE_ID, value: 1, note: 'hello' }],
    ['a source', { measureId: MEASURE_ID, value: 1, source: 'manual' }],
    ['an id that is not a guid', { measureId: 'body-weight', value: 1 }],
    ['a negative value', { measureId: MEASURE_ID, value: -1 }],
    ['a value at the cap', { measureId: MEASURE_ID, value: MAX_MEASURE_VALUE }],
    ['a value that is not finite', { measureId: MEASURE_ID, value: Number.POSITIVE_INFINITY }],
    ['a value sent as text', { measureId: MEASURE_ID, value: '79.4' }],
    ['an unknown unit', { measureId: MEASURE_ID, value: 1, unit: 'stone' }],
    ['a day that is not a calendar date', { measureId: MEASURE_ID, value: 1, date: '2027-02-30' }],
    ['an instant for a day', { measureId: MEASURE_ID, value: 1, date: '2027-02-14T10:00:00Z' }],
  ])('refuses %s', (_label, input) => {
    expect(proposeMeasureEntryInputSchema.safeParse(input).success).toBe(false)
  })
})

describe('buildMeasureProposal', () => {
  it('echoes the entry with the measure name and the amount as the person reads it', () => {
    expect(
      buildMeasureProposal(
        measure(),
        { measureId: MEASURE_ID, value: 79.4, unit: 'kg', date: '2027-02-14' },
        TODAY,
      ),
    ).toEqual({
      measureId: MEASURE_ID,
      measureName: 'Body weight',
      value: 79.4,
      unit: 'kg',
      date: '2027-02-14',
      amount: '79.4 kg',
    })
  })

  it('shows the amount in the unit the value was given in', () => {
    const proposal = buildMeasureProposal(
      measure(),
      { measureId: MEASURE_ID, value: 175, unit: 'lb' },
      TODAY,
    )
    expect(proposal).toMatchObject({ amount: '175.0 lb', unit: 'lb', value: 175 })
  })

  it('defaults the day to today', () => {
    const proposal = buildMeasureProposal(
      measure(),
      { measureId: MEASURE_ID, value: 79.4, unit: 'kg' },
      TODAY,
    )
    expect(proposal).toMatchObject({ date: TODAY })
  })

  it('leaves the unit out for a measure that takes none', () => {
    const proposal = buildMeasureProposal(
      measure({ name: 'Push-ups', dimension: 'free', freeUnit: 'reps' }),
      { measureId: MEASURE_ID, value: 12 },
      TODAY,
    )
    expect(proposal).toEqual({
      measureId: MEASURE_ID,
      measureName: 'Push-ups',
      value: 12,
      date: TODAY,
      amount: '12 reps',
    })
  })

  it.each([
    ['duration', 450, '7 h 30 min'],
    ['done', 1, 'Done'],
    ['count', 3, '3'],
  ] as const)('words a %s value as the goal page does', (dimension, value, amount) => {
    const proposal = buildMeasureProposal(
      measure({ dimension }),
      { measureId: MEASURE_ID, value },
      TODAY,
    )
    expect(proposal).toMatchObject({ amount })
  })

  it.each([
    ['a mass with no unit', measure(), { value: 79.4 }, 'Name a mass unit'],
    ['a mass in a distance unit', measure(), { value: 79.4, unit: 'km' }, 'Name a mass unit'],
    [
      'a unit on a measure that takes none',
      measure({ dimension: 'count' }),
      { value: 3, unit: 'kg' },
      'This measure takes no unit',
    ],
    ['a fractional count', measure({ dimension: 'count' }), { value: 2.5 }, 'Enter a whole number'],
    [
      'a done value that is neither',
      measure({ dimension: 'done' }),
      { value: 2 },
      'Enter done or not done',
    ],
    [
      'a day in the future',
      measure(),
      { value: 79.4, unit: 'kg', date: '2027-02-16' },
      FUTURE_ENTRY_ERROR,
    ],
    [
      'a day before the backfill window',
      measure(),
      { value: 79.4, unit: 'kg', date: '2025-02-15' },
      BACKFILL_ERROR,
    ],
  ] as const)('answers a plain error for %s', (_label, target, fields, error) => {
    expect(buildMeasureProposal(target, { measureId: MEASURE_ID, ...fields }, TODAY)).toEqual({
      error,
    })
  })
})

describe('parseMeasureProposal', () => {
  const PROPOSAL = {
    measureId: MEASURE_ID,
    measureName: 'Body weight',
    value: 79.4,
    unit: 'kg',
    date: '2027-02-14',
    amount: '79.4 kg',
  }

  it('reads back what the tool built', () => {
    expect(parseMeasureProposal(PROPOSAL)).toEqual(PROPOSAL)
  })

  it.each([
    ['a tool error', { error: 'Measure not found' }],
    ['nothing', undefined],
    ['a proposal with an extra key', { ...PROPOSAL, html: '<b>hi</b>' }],
    ['a proposal with no measure id', { ...PROPOSAL, measureId: undefined }],
    ['a proposal whose amount is not text', { ...PROPOSAL, amount: { __html: '<b>79</b>' } }],
    ['a proposal whose day is not a date', { ...PROPOSAL, date: 'tomorrow' }],
  ])('is null for %s', (_label, result) => {
    expect(parseMeasureProposal(result)).toBeNull()
  })
})
