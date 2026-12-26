import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sessionPlanSchema, type SessionItem, type SessionPlan } from '@/lib/schemas/session-plan'
import {
  applyPlanChange,
  parsePlanChangeProposal,
  planChangeCardDetail,
  planChangeCardSummary,
  type PlanChangeInput,
  type PlanChangeProposal,
  planChangeSchema,
} from './plan-change'

const SWAP_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ID = '33333333-3333-4333-8333-333333333333'

const squat: SessionItem = {
  id: 'squat',
  name: 'Goblet squat',
  dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 90, weight: '2 × 12 kg' },
  cues: ['Chest up'],
  edited: true,
}
const push: SessionItem = {
  id: 'push',
  name: 'Push-up',
  variant: 'Knee push-up',
  dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 8, restSec: 60 },
  cues: ['Straight line'],
}
const plank: SessionItem = {
  id: 'plank',
  name: 'Side plank',
  dose: { kind: 'hold', holds: 2, holdSec: 30, perSide: true },
  cues: [],
}
const jog: SessionItem = {
  id: 'jog',
  name: 'Jog',
  dose: { kind: 'duration', minutes: 20, effort: 'easy' },
  cues: [],
}
const hills: SessionItem = {
  id: 'hills',
  name: 'Hills',
  dose: { kind: 'intervals', rounds: 6, workSec: 30, restSec: 60 },
  cues: [],
}
const loop: SessionItem = {
  id: 'loop',
  name: 'Loop',
  dose: {
    kind: 'circuit',
    rounds: 3,
    parts: [{ id: 'row', name: 'Row', dose: { kind: 'duration', minutes: 2 } }],
  },
  cues: [],
}

// i1 squat, i2 push, i3 plank, i4 jog, i5 hills, i6 loop; i7 jog on the other route.
const PLAN: SessionPlan = {
  routes: [
    { id: 'main', name: 'Main', items: [squat, push, plank, jog, hills, loop] },
    { id: 'short', name: 'Short', items: [jog] },
  ],
}

function applied(change: PlanChangeInput, newIds: readonly string[] = []) {
  const result = applyPlanChange(PLAN, planChangeSchema.parse(change), newIds)
  if ('error' in result) throw new Error(result.error)
  expect(sessionPlanSchema.safeParse(result.plan).success).toBe(true)
  return result
}

function refusal(change: PlanChangeInput, newIds: readonly string[] = [], plan = PLAN): string {
  const result = applyPlanChange(plan, planChangeSchema.parse(change), newIds)
  if (!('error' in result)) throw new Error('expected a refusal')
  return result.error
}

const itemsOf = (plan: SessionPlan): readonly SessionItem[] => plan.routes[0]!.items

describe('applyPlanChange', () => {
  it('swaps an item: a new one of the same kind, no weight, cues or variant carried over', () => {
    const { plan, lines } = applied(
      { changes: [{ item: 'i1', action: 'swap', name: 'Leg press', sets: 2 }] },
      [SWAP_ID],
    )
    expect(itemsOf(plan)[0]).toEqual({
      id: SWAP_ID,
      name: 'Leg press',
      dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 10, restSec: 90 },
      cues: [],
    })
    expect(lines).toEqual([
      {
        action: 'swap',
        name: 'Goblet squat',
        before: 'Goblet squat: 3 sets of 8 to 10 at 2 × 12 kg, rest 90 s',
        newName: 'Leg press',
        after: 'Leg press: 2 sets of 8 to 10, rest 90 s',
      },
    ])
  })

  it('leaves every other item, its cues, dose and mark, and the other route as they were', () => {
    const { plan } = applied({ changes: [{ item: 'i4', action: 'lower', minutes: 15 }] })
    const [main, short] = plan.routes
    expect(JSON.stringify(main!.items.toSpliced(3, 1))).toBe(
      JSON.stringify(PLAN.routes[0]!.items.toSpliced(3, 1)),
    )
    expect(short).toBe(PLAN.routes[1])
    expect(main!.items[3]).toEqual({
      ...jog,
      dose: { kind: 'duration', minutes: 15, effort: 'easy' },
    })
  })

  it.each<[string, PlanChangeInput['changes'], number, object]>([
    ['sets', [{ item: 'i1', action: 'lower', sets: 2 }], 0, { sets: 2, repsMin: 8, repsMax: 10 }],
    ['reps', [{ item: 'i1', action: 'lower', reps: 6 }], 0, { sets: 3, repsMin: 6, repsMax: 6 }],
    ['the range', [{ item: 'i1', action: 'lower', reps: 9 }], 0, { repsMin: 8, repsMax: 9 }],
    ['weight', [{ item: 'i1', action: 'lower', weight: 10 }], 0, { weight: '2 × 10 kg' }],
    ['holds', [{ item: 'i3', action: 'lower', holds: 1 }], 2, { holds: 1, holdSec: 30 }],
    ['hold time', [{ item: 'i3', action: 'lower', seconds: 20 }], 2, { holds: 2, holdSec: 20 }],
    ['rounds', [{ item: 'i5', action: 'lower', rounds: 4 }], 4, { rounds: 4, workSec: 30 }],
    ['work time', [{ item: 'i5', action: 'lower', seconds: 20 }], 4, { rounds: 6, workSec: 20 }],
    ['a circuit', [{ item: 'i6', action: 'lower', rounds: 2 }], 5, { rounds: 2 }],
  ])('lowers %s', (_name, changes, at, dose) => {
    const { plan } = applied({ changes })
    const before = itemsOf(PLAN)[at]!
    expect(itemsOf(plan)[at]).toEqual({ ...before, dose: { ...before.dose, ...dose } })
  })

  it('drops an item and says so with no "after"', () => {
    const { plan, lines } = applied({ changes: [{ item: 'i3', action: 'drop' }] })
    expect(itemsOf(plan).map(({ id }) => id)).toEqual(['squat', 'push', 'jog', 'hills', 'loop'])
    expect(lines).toEqual([
      { action: 'drop', name: 'Side plank', before: 'Side plank: 2 holds of 30 s each side' },
    ])
  })

  it('reorders the items that stay, a swapped one by its old ref', () => {
    const { plan, order, lines } = applied(
      {
        changes: [
          { item: 'i4', action: 'swap', name: 'Swim', minutes: 15 },
          { item: 'i6', action: 'drop' },
        ],
        order: ['i4', 'i1', 'i2', 'i3', 'i5'],
      },
      [SWAP_ID],
    )
    expect(itemsOf(plan).map(({ id }) => id)).toEqual([SWAP_ID, 'squat', 'push', 'plank', 'hills'])
    expect(order).toEqual({
      before: ['Goblet squat', 'Push-up (Knee push-up)', 'Side plank', 'Swim', 'Hills'],
      after: ['Swim', 'Goblet squat', 'Push-up (Knee push-up)', 'Side plank', 'Hills'],
    })
    expect(lines).toHaveLength(2)
  })

  it('leaves out an order that is the one they are in', () => {
    const { order } = applied({
      changes: [{ item: 'i7', action: 'lower', minutes: 10 }],
      order: ['i7'],
    })
    expect(order).toBeUndefined()
  })

  it('names the route only when the plan has a choice', () => {
    expect(applied({ changes: [{ item: 'i4', action: 'drop' }] }).routeName).toBe('Main')
    const single = applyPlanChange(
      { routes: [PLAN.routes[0]!] },
      { changes: [{ item: 'i4', action: 'drop' }] },
      [],
    )
    expect(single).not.toHaveProperty('routeName')
  })

  it('cleans the new name: one line, no markup, no quote that could end its frame', () => {
    const { plan } = applied(
      { changes: [{ item: 'i4', action: 'swap', name: ' <b>Easy</b>\n"swim" ' }] },
      [SWAP_ID],
    )
    expect(itemsOf(plan)[3]!.name).not.toMatch(/[<>"\n]/)
  })

  it.each<[string, PlanChangeInput, string]>([
    ['nothing', {}, 'Say what to change: an item, or the order.'],
    ['an empty list', { changes: [] }, 'Say what to change: an item, or the order.'],
    ['an unknown item', { changes: [{ item: 'i9', action: 'drop' }] }, 'no item i9 in this plan'],
    ['an unknown item in the order', { order: ['i9'] }, 'no item i9 in this plan'],
    [
      'one item twice',
      {
        changes: [
          { item: 'i1', action: 'drop' },
          { item: 'i1', action: 'lower', sets: 1 },
        ],
      },
      'Item i1 is changed twice.',
    ],
    [
      'two routes',
      {
        changes: [
          { item: 'i1', action: 'drop' },
          { item: 'i7', action: 'lower', minutes: 5 },
        ],
      },
      'from different routes',
    ],
    ['the only item', { changes: [{ item: 'i7', action: 'drop' }] }, 'At least one item'],
    [
      'numbers that read the same',
      { changes: [{ item: 'i4', action: 'lower', minutes: 19.9999 }] },
      'is already 20 min',
    ],
    ['the same order', { order: ['i1', 'i2', 'i3', 'i4', 'i5', 'i6'] }, 'already in that order'],
    ['part of an order', { order: ['i2', 'i1'] }, 'every item that stays, once: i1, i2, i3'],
    [
      'an order with one twice',
      { order: ['i1', 'i1', 'i3', 'i4', 'i5', 'i6'] },
      'every item that stays, once',
    ],
    ['a swap with no name', { changes: [{ item: 'i4', action: 'swap' }] }, 'needs a name'],
    [
      'a name of nothing readable',
      { changes: [{ item: 'i4', action: 'swap', name: '<>' }] },
      'needs a name',
    ],
    [
      'a swap for itself',
      { changes: [{ item: 'i2', action: 'swap', name: 'knee push-up' }] },
      'already Knee push-up',
    ],
    [
      'a swap of a circuit',
      { changes: [{ item: 'i6', action: 'swap', name: 'Swim' }] },
      'a circuit',
    ],
    [
      'a weight on a swap',
      { changes: [{ item: 'i1', action: 'swap', name: 'Leg press', weight: 5 }] },
      'no weight',
    ],
    [
      'a name on a lower',
      { changes: [{ item: 'i4', action: 'lower', name: 'Swim', minutes: 5 }] },
      'use swap',
    ],
    ['no numbers', { changes: [{ item: 'i4', action: 'lower' }] }, 'takes minutes'],
    [
      'the same numbers',
      { changes: [{ item: 'i4', action: 'lower', minutes: 20 }] },
      'already 20 min at easy',
    ],
    [
      'numbers of another kind',
      { changes: [{ item: 'i4', action: 'lower', sets: 2 }] },
      'Jog takes minutes.',
    ],
    [
      'numbers with a drop',
      { changes: [{ item: 'i4', action: 'drop', minutes: 5 }] },
      'takes no numbers',
    ],
    [
      'a weight where none is planned',
      { changes: [{ item: 'i2', action: 'lower', weight: 5 }] },
      'no planned weight',
    ],
  ])('refuses %s', (_name, change, words) => {
    expect(refusal(change, [SWAP_ID])).toContain(words)
  })

  // The limit is the plan itself: only a check-in's progression takes a step up.
  it.each<[string, PlanChangeInput['changes']]>([
    ['more sets', [{ item: 'i1', action: 'lower', sets: 4 }]],
    ['fewer sets of more reps', [{ item: 'i1', action: 'lower', sets: 1, reps: 11 }]],
    ['more weight', [{ item: 'i1', action: 'lower', weight: 12.5 }]],
    ['more minutes on a swap', [{ item: 'i4', action: 'swap', name: 'Swim', minutes: 21 }]],
    ['a longer hold', [{ item: 'i3', action: 'lower', seconds: 31 }]],
    ['longer work', [{ item: 'i5', action: 'lower', rounds: 1, seconds: 45 }]],
    ['a rung up', [{ item: 'i2', action: 'swap', name: 'Decline push-up', sets: 1 }]],
  ])('refuses %s', (_name, changes) => {
    expect(refusal({ changes }, [SWAP_ID])).toContain('harder than planned')
  })

  it('refuses new ids that do not fit the swaps', () => {
    const swap: PlanChangeInput = { changes: [{ item: 'i4', action: 'swap', name: 'Swim' }] }
    expect(refusal(swap, [])).toContain('not a plan that can be saved')
    expect(refusal(swap, [SWAP_ID, OTHER_ID])).toContain('not a plan that can be saved')
    expect(refusal(swap, ['squat'])).toContain('not a plan that can be saved')
  })
})

describe('the input schema', () => {
  it.each([
    { changes: [{ item: 'i1', action: 'drop' }], eventId: 'x' },
    { changes: [{ item: 'i1', action: 'swap', name: 'Swim', cues: ['x'] }] },
    { changes: [{ item: 'i1', action: 'harder' }] },
    { changes: [{ item: 'i1', action: 'lower', sets: 0 }] },
    { changes: [{ item: 'i1', action: 'lower', sets: 1.5 }] },
  ])('refuses %j', (input) => {
    expect(planChangeSchema.safeParse(input).success).toBe(false)
  })
})

const PROPOSAL: PlanChangeProposal = {
  eventId: '11111111-1111-4111-8111-111111111111',
  title: 'Strength',
  startAt: '2026-12-26T18:00:00.000Z',
  planVersion: 'a',
  afterVersion: 'b',
  change: { changes: [{ item: 'i4', action: 'swap', name: 'Swim', minutes: 15 }] },
  newIds: [SWAP_ID],
  lines: [
    {
      action: 'swap',
      name: 'Jog',
      before: 'Jog: 20 min',
      newName: 'Swim',
      after: 'Swim: 15 min',
    },
    { action: 'drop', name: 'Plank', before: 'Plank: 2 holds of 30 s' },
    { action: 'lower', name: 'Squat', before: 'Squat: 3 sets of 8', after: 'Squat: 2 sets of 8' },
  ],
  order: { before: ['Swim', 'Squat'], after: ['Squat', 'Swim'] },
}

describe('the card', () => {
  it('parses a proposal and nothing else', () => {
    expect(parsePlanChangeProposal(PROPOSAL)).toEqual(PROPOSAL)
    expect(parsePlanChangeProposal({ error: 'no' })).toBeNull()
    expect(parsePlanChangeProposal({ ...PROPOSAL, extra: 1 })).toBeNull()
    expect(parsePlanChangeProposal({ ...PROPOSAL, lines: [], order: undefined })).toBeNull()
  })

  it('names the change before and after it is saved', () => {
    expect(planChangeCardSummary(PROPOSAL, false)).toBe(
      'Change the plan of Strength: Jog to Swim, drop Plank, less Squat, new order',
    )
    expect(planChangeCardSummary({ ...PROPOSAL, order: undefined }, true)).toBe(
      'Changed the plan of Strength: Jog to Swim, drop Plank, less Squat',
    )
  })

  it('holds every before and after in one detail line', () => {
    expect(planChangeCardDetail(PROPOSAL)).toBe(
      'Jog: 20 min → Swim: 15 min; Plank: 2 holds of 30 s → dropped; Squat: 3 sets of 8 → Squat: 2 sets of 8; new order: Squat, Swim',
    )
    expect(planChangeCardDetail({ ...PROPOSAL, lines: [] })).toBe('new order: Squat, Swim')
    expect(planChangeCardDetail({ ...PROPOSAL, order: undefined })).not.toContain('order')
  })
})

it('is client-safe: no database, auth, node or server import', () => {
  const source = readFileSync(join(import.meta.dirname, 'plan-change.ts'), 'utf8')
  expect(source).not.toMatch(/from ['"](?:@\/(?:db|auth|server)|drizzle-orm|server-only|node:)/)
})
