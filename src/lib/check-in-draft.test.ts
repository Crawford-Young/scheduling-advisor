import { describe, expect, it } from 'vitest'
import type { CheckInResult, SessionItem } from '@/lib/schemas/session-plan'
import {
  buildCheckInResults,
  checkInFieldGroup,
  initialItemDraft,
  markDoneIfUnset,
  matchesSavedResults,
  type ItemDraft,
} from './check-in-draft'

function item(overrides: Partial<SessionItem> & Pick<SessionItem, 'dose'>): SessionItem {
  return { id: 'x', name: 'Thing', cues: [], ...overrides }
}

const SETS = item({
  id: 'goblet',
  name: 'Goblet squat',
  dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 60, weight: '25 lb' },
})
const SETS_PER_SIDE = item({
  id: 'lunge',
  name: 'Lunge',
  dose: { kind: 'sets', sets: 2, repsMin: 6, repsMax: 6, restSec: 0, perSide: true },
})
const HOLD = item({ id: 'plank', name: 'Plank', dose: { kind: 'hold', holds: 2, holdSec: 30 } })
const HOLD_PER_SIDE = item({
  id: 'side',
  name: 'Side plank',
  dose: { kind: 'hold', holds: 1, holdSec: 20, perSide: true },
})
const DURATION = item({ id: 'walk', name: 'Walk', dose: { kind: 'duration', minutes: 1.5 } })
const INTERVALS = item({
  id: 'bike',
  name: 'Bike',
  dose: { kind: 'intervals', rounds: 6, workSec: 30, restSec: 30 },
})
const CIRCUIT = item({
  id: 'fin',
  name: 'Finisher',
  dose: {
    kind: 'circuit',
    rounds: 3,
    parts: [{ id: 'b', name: 'Burpee', dose: { kind: 'duration', minutes: 1 } }],
  },
})

function draft(overrides: Partial<ItemDraft> = {}): ItemDraft {
  return { status: 'done', values: [], weight: '', note: '', ...overrides }
}

describe('checkInFieldGroup', () => {
  it('asks for reps per set, with a weight field', () => {
    expect(checkInFieldGroup(SETS.dose)).toEqual({
      legend: 'Reps per set',
      fields: [
        { label: 'Set 1', inputMode: 'numeric' },
        { label: 'Set 2', inputMode: 'numeric' },
        { label: 'Set 3', inputMode: 'numeric' },
      ],
      hasWeight: true,
    })
  })

  it('asks for each side of each set when the sets are per side', () => {
    expect(checkInFieldGroup(SETS_PER_SIDE.dose).fields.map((f) => f.label)).toEqual([
      'Set 1 left',
      'Set 1 right',
      'Set 2 left',
      'Set 2 right',
    ])
  })

  it('asks for seconds per hold, doubled per side', () => {
    expect(checkInFieldGroup(HOLD.dose)).toEqual({
      legend: 'Seconds held',
      fields: [
        { label: 'Hold 1', inputMode: 'numeric' },
        { label: 'Hold 2', inputMode: 'numeric' },
      ],
      // A hold actual records a weight too (a loaded carry, a weighted plank).
      hasWeight: true,
    })
    expect(checkInFieldGroup(HOLD_PER_SIDE.dose).fields.map((f) => f.label)).toEqual([
      'Hold 1 left',
      'Hold 1 right',
    ])
  })

  it('asks for minutes, as a decimal', () => {
    expect(checkInFieldGroup(DURATION.dose)).toEqual({
      legend: 'Duration',
      fields: [{ label: 'Minutes', inputMode: 'decimal' }],
      hasWeight: false,
    })
  })

  it('asks for rounds completed out of the planned rounds, for intervals and circuits', () => {
    expect(checkInFieldGroup(INTERVALS.dose)).toEqual({
      legend: 'Rounds completed',
      fields: [{ label: 'Out of 6', inputMode: 'numeric' }],
      hasWeight: false,
    })
    expect(checkInFieldGroup(CIRCUIT.dose).fields).toEqual([
      { label: 'Out of 3', inputMode: 'numeric' },
    ])
  })
})

describe('initialItemDraft — from the plan', () => {
  it('leaves the result unchosen and prefills the planned numbers', () => {
    expect(initialItemDraft(SETS, undefined)).toEqual({
      status: null,
      values: ['8', '8', '8'],
      weight: '25 lb',
      note: '',
    })
    expect(initialItemDraft(SETS_PER_SIDE, undefined).values).toEqual(['6', '6', '6', '6'])
    expect(initialItemDraft(HOLD_PER_SIDE, undefined).values).toEqual(['20', '20'])
    expect(initialItemDraft(DURATION, undefined).values).toEqual(['1.5'])
    expect(initialItemDraft(INTERVALS, undefined).values).toEqual(['6'])
    expect(initialItemDraft(CIRCUIT, undefined).values).toEqual(['3'])
  })

  it('leaves the weight empty when the plan names none', () => {
    expect(initialItemDraft(SETS_PER_SIDE, undefined).weight).toBe('')
  })
})

describe('initialItemDraft — from a saved check-in', () => {
  it('restores the saved result, numbers, weight and note', () => {
    const saved: CheckInResult = {
      itemId: 'goblet',
      status: 'partial',
      actual: { kind: 'sets', reps: [8, 7, 5], weight: '30 lb' },
      note: 'Grip gave out',
    }
    expect(initialItemDraft(SETS, saved)).toEqual({
      status: 'partial',
      values: ['8', '7', '5'],
      weight: '30 lb',
      note: 'Grip gave out',
    })
  })

  it('restores each kind of saved actual', () => {
    expect(
      initialItemDraft(HOLD, {
        itemId: 'plank',
        status: 'done',
        actual: { kind: 'hold', holdSec: [31, 28] },
      }).values,
    ).toEqual(['31', '28'])
    expect(
      initialItemDraft(DURATION, {
        itemId: 'walk',
        status: 'done',
        actual: { kind: 'duration', minutes: 2.25 },
      }).values,
    ).toEqual(['2.25'])
    expect(
      initialItemDraft(INTERVALS, {
        itemId: 'bike',
        status: 'done',
        actual: { kind: 'intervals', rounds: 5 },
      }).values,
    ).toEqual(['5'])
    expect(
      initialItemDraft(CIRCUIT, {
        itemId: 'fin',
        status: 'partial',
        actual: { kind: 'circuit', rounds: 2 },
      }).values,
    ).toEqual(['2'])
  })

  it('keeps the plan numbers where the saved result has none, or a different kind', () => {
    expect(initialItemDraft(SETS, { itemId: 'goblet', status: 'skipped' })).toEqual({
      status: 'skipped',
      values: ['8', '8', '8'],
      weight: '25 lb',
      note: '',
    })
    expect(
      initialItemDraft(SETS, {
        itemId: 'goblet',
        status: 'done',
        actual: { kind: 'duration', minutes: 3 },
      }).values,
    ).toEqual(['8', '8', '8'])
  })

  it('fills fields the saved actual is short of from the plan, and drops extras', () => {
    expect(
      initialItemDraft(SETS, {
        itemId: 'goblet',
        status: 'done',
        actual: { kind: 'sets', reps: [9] },
      }),
    ).toEqual({ status: 'done', values: ['9', '8', '8'], weight: '', note: '' })
    expect(
      initialItemDraft(HOLD, {
        itemId: 'plank',
        status: 'done',
        actual: { kind: 'hold', holdSec: [1, 2, 3] },
      }).values,
    ).toEqual(['1', '2'])
  })
})

describe('weight on holds', () => {
  it('restores a saved hold weight, and starts empty from the plan', () => {
    expect(initialItemDraft(HOLD, undefined).weight).toBe('')
    expect(
      initialItemDraft(HOLD, {
        itemId: 'plank',
        status: 'done',
        actual: { kind: 'hold', holdSec: [30, 30], weight: '10 lb plate' },
      }).weight,
    ).toBe('10 lb plate')
  })

  it('records a hold weight when one is typed, and none when blank', () => {
    expect(
      buildCheckInResults([HOLD], [draft({ values: ['30', '25'], weight: ' 10 lb ' })]),
    ).toEqual({
      results: [
        {
          itemId: 'plank',
          status: 'done',
          actual: { kind: 'hold', holdSec: [30, 25], weight: '10 lb' },
        },
      ],
    })
    expect(buildCheckInResults([HOLD], [draft({ values: ['30', '25'], weight: '  ' })])).toEqual({
      results: [{ itemId: 'plank', status: 'done', actual: { kind: 'hold', holdSec: [30, 25] } }],
    })
  })
})

describe('matchesSavedResults', () => {
  const ITEMS = [SETS, SETS_PER_SIDE, DURATION, CIRCUIT]
  const MATCHING: CheckInResult[] = [
    { itemId: 'goblet', status: 'done', actual: { kind: 'sets', reps: [8, 8, 7] } },
    { itemId: 'lunge', status: 'partial', actual: { kind: 'sets', reps: [6, 6, 5, 5] } },
    { itemId: 'walk', status: 'skipped', note: 'Rain' },
    { itemId: 'fin', status: 'done', actual: { kind: 'circuit', rounds: 3 } },
  ]

  function withResult(index: number, result: CheckInResult): CheckInResult[] {
    return MATCHING.map((r, i) => (i === index ? result : r))
  }

  it('is true when every item has a result in its own kind and value count', () => {
    expect(matchesSavedResults(ITEMS, MATCHING)).toBe(true)
    expect(matchesSavedResults(ITEMS, [...MATCHING].reverse())).toBe(true)
  })

  it('is false once the plan holds more sets than the saved result', () => {
    const grown = item({ ...SETS, dose: { ...SETS.dose, sets: 4 } as SessionItem['dose'] })
    expect(matchesSavedResults([grown, SETS_PER_SIDE, DURATION, CIRCUIT], MATCHING)).toBe(false)
  })

  it('is false when a per-side item lost its second side, or gained one', () => {
    const oneSide = withResult(1, {
      itemId: 'lunge',
      status: 'done',
      actual: { kind: 'sets', reps: [6, 6] },
    })
    expect(matchesSavedResults(ITEMS, oneSide)).toBe(false)
  })

  it("is false when a saved actual is no longer the item's kind", () => {
    const hold = withResult(0, {
      itemId: 'goblet',
      status: 'done',
      actual: { kind: 'hold', holdSec: [30, 30, 30] },
    })
    expect(matchesSavedResults(ITEMS, hold)).toBe(false)
  })

  it('is false when an item has no result, or a result names an item not on the route', () => {
    expect(matchesSavedResults(ITEMS, MATCHING.slice(1))).toBe(false)
    expect(
      matchesSavedResults(ITEMS.slice(1), [
        ...MATCHING.slice(1),
        { itemId: 'gone', status: 'skipped' },
      ]),
    ).toBe(false)
  })

  it('is false for a done result with no numbers, or a skipped one with numbers', () => {
    expect(matchesSavedResults(ITEMS, withResult(0, { itemId: 'goblet', status: 'done' }))).toBe(
      false,
    )
    const skippedWithNumbers = withResult(2, {
      itemId: 'walk',
      status: 'skipped',
      actual: { kind: 'duration', minutes: 1 },
    })
    expect(matchesSavedResults(ITEMS, skippedWithNumbers)).toBe(false)
  })
})

describe('markDoneIfUnset', () => {
  it('marks an unchosen item done', () => {
    expect(markDoneIfUnset(draft({ status: null })).status).toBe('done')
  })

  it("never overrides the user's own choice", () => {
    const partial = draft({ status: 'partial' })
    expect(markDoneIfUnset(partial)).toBe(partial)
  })
})

describe('buildCheckInResults', () => {
  it('records each item in its own measure', () => {
    const items = [SETS, SETS_PER_SIDE, HOLD_PER_SIDE, DURATION, INTERVALS, CIRCUIT]
    const drafts = [
      draft({ values: ['8', '7', '6'], weight: ' 30 lb ' }),
      draft({ status: 'partial', values: ['6', '5', '6', '4'] }),
      draft({ values: ['22', '18'] }),
      draft({ values: ['1.75'] }),
      draft({ values: ['6'] }),
      draft({ status: 'partial', values: ['2'], note: '  Ran out of time ' }),
    ]
    expect(buildCheckInResults(items, drafts)).toEqual({
      results: [
        {
          itemId: 'goblet',
          status: 'done',
          actual: { kind: 'sets', reps: [8, 7, 6], weight: '30 lb' },
        },
        { itemId: 'lunge', status: 'partial', actual: { kind: 'sets', reps: [6, 5, 6, 4] } },
        { itemId: 'side', status: 'done', actual: { kind: 'hold', holdSec: [22, 18] } },
        { itemId: 'walk', status: 'done', actual: { kind: 'duration', minutes: 1.75 } },
        { itemId: 'bike', status: 'done', actual: { kind: 'intervals', rounds: 6 } },
        {
          itemId: 'fin',
          status: 'partial',
          actual: { kind: 'circuit', rounds: 2 },
          note: 'Ran out of time',
        },
      ],
    })
  })

  it('records a skipped item with no numbers, keeping its note', () => {
    expect(
      buildCheckInResults(
        [SETS, HOLD],
        [
          draft({ status: 'skipped', values: ['oops'] }),
          draft({ status: 'skipped', values: ['1', '2'], note: 'Sore wrist' }),
        ],
      ),
    ).toEqual({
      results: [
        { itemId: 'goblet', status: 'skipped' },
        { itemId: 'plank', status: 'skipped', note: 'Sore wrist' },
      ],
    })
  })

  it('accepts 0 as a real result', () => {
    expect(buildCheckInResults([INTERVALS], [draft({ values: ['0'] })])).toEqual({
      results: [{ itemId: 'bike', status: 'done', actual: { kind: 'intervals', rounds: 0 } }],
    })
  })

  it('asks for a result on every item, naming the first one missing', () => {
    expect(
      buildCheckInResults(
        [SETS, HOLD],
        [draft({ values: ['8', '8', '8'] }), draft({ status: null })],
      ),
    ).toEqual({ error: 'Choose Done, Partly or Skipped for Plank.', itemId: 'plank' })
  })

  it('rejects a blank, negative, or non-numeric field', () => {
    const error = {
      error: 'Enter a number of 0 or more in each field for Goblet squat.',
      itemId: 'goblet',
    }
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '', '8'] })])).toEqual(error)
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '-1', '8'] })])).toEqual(error)
    expect(buildCheckInResults([SETS], [draft({ values: ['8', 'abc', '8'] })])).toEqual(error)
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '8'] })])).toEqual(error)
  })

  it('accepts whole minutes and decimal minutes, but not a stray dot', () => {
    expect(buildCheckInResults([DURATION], [draft({ values: ['2'] })])).toEqual({
      results: [{ itemId: 'walk', status: 'done', actual: { kind: 'duration', minutes: 2 } }],
    })
    expect(buildCheckInResults([DURATION], [draft({ values: ['2.'] })])).toEqual({
      error: 'Enter a number of 0 or more in each field for Walk.',
      itemId: 'walk',
    })
  })

  it('rejects numbers beyond what a check-in can hold', () => {
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '8', '9999'] })])).toEqual({
      error: 'Some numbers are too large to save.',
    })
  })
})

describe('buildCheckInResults — typed minutes', () => {
  const typed = (value: string): ReturnType<typeof buildCheckInResults> =>
    buildCheckInResults([DURATION], [draft({ status: 'done', values: [value], weight: '' })])

  it.each(['22,5', '22.5'])('reads %s as 22.5', (value) => {
    expect(typed(value)).toMatchObject({ results: [{ actual: { minutes: 22.5 } }] })
  })

  it('says what to type for a number that reads two ways', () => {
    expect(typed('1,000')).toEqual({
      error: 'Write 1000 or 1 instead of 1,000 for Walk.',
      itemId: 'walk',
    })
  })

  it.each([
    ['30,5', 'Enter a whole number in each field for Plank.'],
    ['30.5', 'Enter a whole number in each field for Plank.'],
    ['1,234', 'Enter a whole number in each field for Plank.'],
    ['30,', 'Enter a whole number in each field for Plank.'],
    [',5', 'Enter a whole number in each field for Plank.'],
    ['1 000', 'Enter a whole number in each field for Plank.'],
    ['-1,000', 'Enter a number of 0 or more in each field for Plank.'],
  ])('refuses %s in a whole-number field, saying why', (value, error) => {
    expect(buildCheckInResults([HOLD], [draft({ status: 'done', values: [value, '30'] })])).toEqual(
      { error, itemId: HOLD.id },
    )
  })

  it('pre-fills planned minutes so that they read back as planned', () => {
    const planned = item({ id: 'walk', name: 'Walk', dose: { kind: 'duration', minutes: 1.125 } })
    const started = { ...initialItemDraft(planned, undefined), status: 'done' as const }
    expect(buildCheckInResults([planned], [started])).toMatchObject({
      results: [{ actual: { minutes: 1.125 } }],
    })
  })
})

describe('buildCheckInResults — minutes that are no number', () => {
  it.each(['', 'abc', '-5'])('refuses %j in the field’s own words', (value) => {
    expect(
      buildCheckInResults([DURATION], [draft({ status: 'done', values: [value], weight: '' })]),
    ).toEqual({ error: 'Enter a number of 0 or more in each field for Walk.', itemId: 'walk' })
  })
})
