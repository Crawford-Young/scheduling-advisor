import {
  buildCheckInResults,
  checkInFieldGroup,
  cleanText,
  initialItemDraft,
  applyWholeStatus,
  markDoneIfUnset,
  matchesSavedResults,
  type ItemDraft,
} from './check-in-draft'
import type { ItemResult, PlanItem } from './types'

function item(overrides: Partial<PlanItem> & Pick<PlanItem, 'dose'>): PlanItem {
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

  it('gives planned minutes at most one decimal', () => {
    const minutesOf = (minutes: number): readonly string[] =>
      initialItemDraft({ ...DURATION, dose: { kind: 'duration', minutes } }, undefined).values
    expect(minutesOf(1 / 3)).toEqual(['0.3'])
    expect(minutesOf(2.25)).toEqual(['2.3'])
    expect(minutesOf(5)).toEqual(['5'])
  })

  it('leaves the weight empty when the plan names none', () => {
    expect(initialItemDraft(SETS_PER_SIDE, undefined).weight).toBe('')
  })
})

describe('initialItemDraft — from a saved check-in', () => {
  it('restores the saved result, numbers, weight and note', () => {
    const saved: ItemResult = {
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
  const MATCHING: ItemResult[] = [
    { itemId: 'goblet', status: 'done', actual: { kind: 'sets', reps: [8, 8, 7] } },
    { itemId: 'lunge', status: 'partial', actual: { kind: 'sets', reps: [6, 6, 5, 5] } },
    { itemId: 'walk', status: 'skipped', note: 'Rain' },
    { itemId: 'fin', status: 'done', actual: { kind: 'circuit', rounds: 3 } },
  ]

  function withResult(index: number, result: ItemResult): ItemResult[] {
    return MATCHING.map((r, i) => (i === index ? result : r))
  }

  it('is true when every item has a result in its own kind and value count', () => {
    expect(matchesSavedResults(ITEMS, MATCHING)).toBe(true)
    expect(matchesSavedResults(ITEMS, [...MATCHING].reverse())).toBe(true)
  })

  it('is false once the plan holds more sets than the saved result', () => {
    const grown = item({ ...SETS, dose: { ...SETS.dose, sets: 4 } as PlanItem['dose'] })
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

  it('rejects a blank, negative, fractional-where-whole or non-numeric field', () => {
    const error = {
      error: 'Enter a number of 0 or more in each field for Goblet squat.',
      itemId: 'goblet',
    }
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '', '8'] })])).toEqual(error)
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '-1', '8'] })])).toEqual(error)
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '7.5', '8'] })])).toEqual(error)
    expect(buildCheckInResults([SETS], [draft({ values: ['8', 'abc', '8'] })])).toEqual(error)
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '8'] })])).toEqual(error)
  })

  it('accepts whole minutes and decimal minutes, also with the point first or last, but not a dot alone', () => {
    expect(buildCheckInResults([DURATION], [draft({ values: ['2'] })])).toEqual({
      results: [{ itemId: 'walk', status: 'done', actual: { kind: 'duration', minutes: 2 } }],
    })
    for (const [typed, minutes] of [
      ['2.5', 2.5],
      ['.5', 0.5],
      ['5.', 5],
    ] as const) {
      expect(buildCheckInResults([DURATION], [draft({ values: [typed] })])).toMatchObject({
        results: [{ actual: { minutes } }],
      })
    }
    for (const typed of ['.', '1.2.3', '-1']) {
      expect(buildCheckInResults([DURATION], [draft({ values: [typed] })])).toEqual({
        error: 'Enter a number of 0 or more in each field for Walk.',
        itemId: 'walk',
      })
    }
  })

  it('rejects numbers beyond what a check-in can hold', () => {
    expect(buildCheckInResults([SETS], [draft({ values: ['8', '8', '9999'] })])).toEqual({
      error: 'Some numbers are too large to save.',
    })
  })
})

describe('buildCheckInResults — the limits of a check-in', () => {
  const TOO_LARGE = { error: 'Some numbers are too large to save.' }
  const cases: readonly [string, PlanItem, string, string][] = [
    ['reps', SETS, '500', '501'],
    ['seconds held', HOLD, '3600', '3601'],
    ['minutes', DURATION, '1440', '1440.5'],
    ['interval rounds', INTERVALS, '100', '101'],
    ['circuit rounds', CIRCUIT, '100', '101'],
  ]

  function filled(target: PlanItem, value: string): ItemDraft {
    return draft({ values: checkInFieldGroup(target.dose).fields.map(() => value) })
  }

  it.each(cases)('takes %s up to the limit and no further', (_, target, most, over) => {
    expect(buildCheckInResults([target], [filled(target, most)])).toHaveProperty('results')
    expect(buildCheckInResults([target], [filled(target, over)])).toEqual(TOO_LARGE)
  })

  it('refuses a number too long to hold at all', () => {
    expect(buildCheckInResults([DURATION], [draft({ values: ['9'.repeat(400)] })])).toEqual(
      TOO_LARGE,
    )
  })

  it('cuts a weight to 50 characters and a note to 500 rather than refusing them', () => {
    const typed = draft({
      values: ['8', '8', '8'],
      weight: 'w'.repeat(51),
      note: `${'n'.repeat(499)}\u{1F4AA}`,
    })
    expect(buildCheckInResults([SETS], [typed])).toMatchObject({
      results: [{ note: 'n'.repeat(499), actual: { weight: 'w'.repeat(50) } }],
    })
  })

  it('cleans the note of a skipped item too, and omits one with nothing left', () => {
    const skipped = (note: string): ItemDraft => draft({ status: 'skipped', note })
    expect(buildCheckInResults([SETS], [skipped(' Sore\u0000 \uD83D')])).toEqual({
      results: [{ itemId: 'goblet', status: 'skipped', note: 'Sore' }],
    })
    expect(buildCheckInResults([SETS], [skipped('\u0000\uDCAA')])).toEqual({
      results: [{ itemId: 'goblet', status: 'skipped' }],
    })
  })

  it('has nothing to send for a route with no items, which the server would refuse', () => {
    expect(buildCheckInResults([], [])).toEqual({ error: 'Nothing to check in' })
  })
})

describe('applyWholeStatus', () => {
  const ITEMS = [SETS, SETS_PER_SIDE, HOLD_PER_SIDE, DURATION, INTERVALS, CIRCUIT]
  const DRAFTS = ITEMS.map((target) => initialItemDraft(target, undefined))

  it('marks every item done, keeping what was typed, and builds matching results', () => {
    const done = applyWholeStatus(DRAFTS, 'done')
    expect(done).toEqual(DRAFTS.map((d) => ({ ...d, status: 'done' })))
    const built = buildCheckInResults(ITEMS, done)
    expect('results' in built && matchesSavedResults(ITEMS, built.results)).toBe(true)
  })

  it('marks every item skipped, over an earlier choice, with no numbers', () => {
    const skipped = applyWholeStatus(applyWholeStatus(DRAFTS, 'done'), 'skipped')
    expect(buildCheckInResults(ITEMS, skipped)).toEqual({
      results: ITEMS.map((target) => ({ itemId: target.id, status: 'skipped' })),
    })
  })

  it('leaves the drafts it was given alone', () => {
    applyWholeStatus(DRAFTS, 'done')
    expect(DRAFTS.every((d) => d.status === null)).toBe(true)
  })
})

describe('cleanText', () => {
  it('removes U+0000 and lone surrogates, then trims', () => {
    expect(cleanText(' a\u0000b\uD83Dc\uDCAA \u0000', 20)).toBe('abc')
    expect(cleanText('\uD83D\u0000\uDCAA', 20)).toBe('')
  })

  it('keeps a whole surrogate pair', () => {
    expect(cleanText('go \u{1F4AA}', 20)).toBe('go \u{1F4AA}')
  })

  it('cuts at the length in UTF-16 units, never inside a pair', () => {
    expect(cleanText('abcdef', 3)).toBe('abc')
    expect(cleanText('ab\u{1F4AA}cd', 4)).toBe('ab\u{1F4AA}')
    expect(cleanText('ab\u{1F4AA}cd', 3)).toBe('ab')
  })
})
