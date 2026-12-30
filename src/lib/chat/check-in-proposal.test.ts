import { describe, expect, it } from 'vitest'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import {
  buildCheckInProposal,
  type CheckInProposal,
  checkInCardDetail,
  checkInCardSummary,
  parseCheckInProposal,
  type ProposeCheckInInput,
  proposeCheckInInputSchema,
} from './check-in-proposal'
import { type SessionWalk, WALK_REFUSALS } from './session-walk'

const PLAN: SessionPlan = {
  routes: [
    {
      id: 'home',
      name: 'Home',
      items: [
        {
          id: 'push',
          name: 'Push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 60, weight: '5 kg' },
          cues: [],
        },
        {
          id: 'plank',
          name: 'Side plank',
          dose: { kind: 'hold', holds: 1, holdSec: 30, perSide: true },
          cues: [],
        },
        { id: 'jog', name: 'Jog', dose: { kind: 'duration', minutes: 20 }, cues: [] },
        {
          id: 'hills',
          name: 'Hills',
          dose: { kind: 'intervals', rounds: 5, workSec: 30, restSec: 60 },
          cues: [],
        },
      ],
    },
    {
      id: 'gym',
      name: 'Gym',
      items: [
        {
          id: 'loop',
          name: 'Loop',
          dose: {
            kind: 'circuit',
            rounds: 1,
            parts: [{ id: 'p', name: 'Row', dose: { kind: 'duration', minutes: 2 } }],
          },
          cues: [],
        },
      ],
    },
  ],
}

const EVENT_ID = '11111111-1111-4111-8111-111111111111'
const START = new Date('2026-12-26T18:00:00Z')
const VERSION = 'a'.repeat(64)

const WALK: SessionWalk = {
  eventId: EVENT_ID,
  title: 'Strength',
  startAt: START,
  endAt: null,
  allDay: false,
  plan: PLAN,
  planVersion: VERSION,
  ownPlan: true,
  inSeries: false,
  checkedIn: false,
}

const ALL_HOME: ProposeCheckInInput = {
  items: [
    { item: 'i1', status: 'partial', values: [8, 8, 3], note: 'last one hard' },
    { item: 'i2', status: 'done' },
    { item: 'i3', status: 'skipped' },
    { item: 'i4', status: 'done', values: [4] },
  ],
}

function proposal(input: ProposeCheckInInput, walk: SessionWalk | null = WALK): CheckInProposal {
  const built = buildCheckInProposal(walk, input)
  if ('error' in built) throw new Error(built.error)
  return built
}

function refusal(input: ProposeCheckInInput, walk: SessionWalk | null = WALK): string {
  const built = buildCheckInProposal(walk, input)
  if (!('error' in built)) throw new Error('expected a refusal')
  return built.error
}

describe('buildCheckInProposal', () => {
  it('turns the reported items into the results the session page would save', () => {
    expect(proposal(ALL_HOME)).toEqual({
      eventId: EVENT_ID,
      title: 'Strength',
      startAt: START.toISOString(),
      planVersion: VERSION,
      routeId: 'home',
      routeName: 'Home',
      results: [
        {
          itemId: 'push',
          status: 'partial',
          actual: { kind: 'sets', reps: [8, 8, 3], weight: '5 kg' },
          note: 'last one hard',
        },
        { itemId: 'plank', status: 'done', actual: { kind: 'hold', holdSec: [30, 30] } },
        { itemId: 'jog', status: 'skipped' },
        { itemId: 'hills', status: 'done', actual: { kind: 'intervals', rounds: 4 } },
      ],
      lines: [
        {
          name: 'Push-up',
          planned: '3 sets of 8 at 5 kg, rest 60 s',
          actual: 'Reps per set: 8, 8, 3 at 5 kg',
        },
        {
          name: 'Side plank',
          planned: '1 hold of 30 s each side',
          actual: 'Seconds held: 30, 30 (left, right)',
        },
        { name: 'Jog', planned: '20 min' },
        { name: 'Hills', planned: '5 rounds: 30 s work, 60 s rest', actual: '4 of 5 rounds' },
      ],
    })
  })

  it('names no route when the plan has only one', () => {
    const single: SessionWalk = { ...WALK, plan: { routes: [PLAN.routes[1]!] } }
    const built = proposal({ items: [{ item: 'i1', status: 'done' }] }, single)
    expect(built.routeId).toBe('gym')
    expect(built).not.toHaveProperty('routeName')
    expect(built.lines[0]?.actual).toBe('1 of 1 round')
  })

  it('takes the items in any order and saves them in plan order', () => {
    const reversed = { items: [...ALL_HOME.items].reverse() }
    expect(proposal(reversed)).toEqual(proposal(ALL_HOME))
  })

  it('records the weight and the minutes the person said', () => {
    const built = proposal({
      items: [
        { item: 'i1', status: 'done', weight: '7.5 kg' },
        { item: 'i2', status: 'skipped' },
        { item: 'i3', status: 'partial', values: [12.5] },
        { item: 'i4', status: 'skipped' },
      ],
    })
    expect(built.lines[0]?.actual).toBe('Reps per set: 8, 8, 8 at 7.5 kg')
    expect(built.lines[2]?.actual).toBe('12.5 min')
  })

  it.each([
    ['a weight, in a series', true, '7.5 kg', true],
    ['a weight, not in a series', false, '7.5 kg', undefined],
    ['no set done, in a series', true, undefined, undefined],
  ])('says whether a weight can carry over: %s', (_, inSeries, weight, carries) => {
    const built = buildCheckInProposal(
      { ...WALK, inSeries },
      {
        items: [
          weight === undefined
            ? { item: 'i1', status: 'skipped' }
            : { item: 'i1', status: 'done', weight },
          { item: 'i2', status: 'skipped' },
          { item: 'i3', status: 'skipped' },
          { item: 'i4', status: 'skipped' },
        ],
      },
    )
    if ('error' in built) throw new Error(built.error)
    expect(built.weightCarries).toBe(carries)
  })

  it.each([
    [
      'a ref the plan does not have',
      [{ item: 'i9', status: 'done' }],
      'There is no item i9 in this plan.',
    ],
    [
      'the same item twice',
      [
        { item: 'i1', status: 'done' },
        { item: 'i1', status: 'skipped' },
      ],
      'Item i1 is reported twice.',
    ],
    [
      'items of two routes',
      [
        { item: 'i1', status: 'done' },
        { item: 'i5', status: 'done' },
      ],
      'These items are from different routes. Report the items of one route only.',
    ],
    [
      'an item left out',
      [
        { item: 'i1', status: 'done' },
        { item: 'i3', status: 'done' },
      ],
      'Every item needs a result. Missing: i2 (Side plank), i4 (Hills).',
    ],
  ] as const)('refuses %s', (_name, items, error) => {
    expect(refusal({ items: [...items] })).toBe(error)
  })

  it('asks for the numbers of an item done in part instead of guessing them', () => {
    const items = ALL_HOME.items.map((item) =>
      item.item === 'i1' ? { item: 'i1', status: 'partial' as const } : item,
    )
    expect(refusal({ items })).toBe(
      'Push-up was done in part, so it needs its numbers: reps for Set 1, Set 2, Set 3. Ask the person.',
    )
  })

  it.each([
    [
      'a hold',
      ALL_HOME.items,
      'i2',
      'Side plank was done in part, so it needs its numbers: seconds for Hold 1 left, Hold 1 right. Ask the person.',
    ],
    [
      'an interval',
      ALL_HOME.items,
      'i4',
      'Hills was done in part, so it needs its numbers: rounds completed, out of 5. Ask the person.',
    ],
    [
      'a circuit',
      [{ item: 'i5', status: 'done' as const }],
      'i5',
      'Loop was done in part, so it needs its numbers: rounds completed, out of 1. Ask the person.',
    ],
  ])('asks for the numbers %s takes', (_name, reported, ref, error) => {
    const items = reported.map((item) =>
      item.item === ref ? { item: ref, status: 'partial' as const } : item,
    )
    expect(refusal({ items })).toBe(error)
  })

  it('says one number, not one numbers, for an item that takes one', () => {
    const items = ALL_HOME.items.map((item) =>
      item.item === 'i3' ? { item: 'i3', status: 'done' as const, values: [10, 10] } : item,
    )
    expect(refusal({ items })).toBe('Jog takes 1 number: minutes. Use 0 for one not done.')
  })

  it('names the numbers an item takes when the count is wrong', () => {
    const items = ALL_HOME.items.map((item) =>
      item.item === 'i2' ? { item: 'i2', status: 'done' as const, values: [30] } : item,
    )
    expect(refusal({ items })).toBe(
      'Side plank takes 2 numbers: seconds for Hold 1 left, Hold 1 right. Use 0 for one not done.',
    )
  })

  it('refuses a number the check-in form refuses', () => {
    const items = ALL_HOME.items.map((item) =>
      item.item === 'i4' ? { item: 'i4', status: 'done' as const, values: [2.5] } : item,
    )
    expect(refusal({ items })).toBe('Enter a whole number in each field for Hills.')
  })

  it('takes minutes with three decimals, which typed text would have to write with four', () => {
    const items = ALL_HOME.items.map((item) =>
      item.item === 'i3' ? { item: 'i3', status: 'done' as const, values: [1.333] } : item,
    )
    expect(JSON.stringify(proposal({ items }))).toContain('1.333 min')
  })

  it.each([
    ['deleted', null, WALK_REFUSALS.gone],
    ['already checked in', { ...WALK, checkedIn: true }, WALK_REFUSALS.checkedIn],
  ])('refuses a session that is %s', (_name, walk, error) => {
    expect(refusal(ALL_HOME, walk)).toBe(error)
  })
})

describe('proposeCheckInInputSchema', () => {
  it('takes no event id, user id or other field from the model', () => {
    expect(proposeCheckInInputSchema.safeParse({ ...ALL_HOME, eventId: EVENT_ID }).success).toBe(
      false,
    )
    expect(proposeCheckInInputSchema.safeParse(ALL_HOME).success).toBe(true)
  })
})

describe('parseCheckInProposal', () => {
  it('reads back what the tool built', () => {
    expect(parseCheckInProposal(proposal(ALL_HOME))).toEqual(proposal(ALL_HOME))
  })

  it.each([
    ['a tool error', { error: 'no' }],
    ['nothing', undefined],
    ['an extra field', { ...proposal(ALL_HOME), userId: 'someone' }],
    ['a line short', { ...proposal(ALL_HOME), lines: proposal(ALL_HOME).lines.slice(1) }],
  ])('draws no card for %s', (_name, result) => {
    expect(parseCheckInProposal(result)).toBeNull()
  })
})

describe('checkInCardSummary', () => {
  it('names the session and counts each result', () => {
    expect(checkInCardSummary(proposal(ALL_HOME), false)).toBe(
      'Check in Strength: 2 done, 1 partly, 1 skipped',
    )
    expect(checkInCardSummary(proposal(ALL_HOME), true)).toBe(
      'Checked in Strength: 2 done, 1 partly, 1 skipped',
    )
  })

  it('leaves out a result nobody gave', () => {
    const built = proposal({ items: [{ item: 'i5', status: 'skipped' }] })
    expect(checkInCardSummary(built, false)).toBe('Check in Strength: 1 skipped')
  })
})

describe('checkInCardDetail', () => {
  it('says what the card holds for every item, in plan order', () => {
    expect(checkInCardDetail(proposal(ALL_HOME))).toBe(
      [
        'Push-up: partly, Reps per set: 8, 8, 3 at 5 kg, note: last one hard',
        'Side plank: done, Seconds held: 30, 30 (left, right)',
        'Jog: skipped',
        'Hills: done, 4 of 5 rounds',
      ].join('; '),
    )
  })
})
