import { describe, it, expect } from 'vitest'
import {
  checkInResultsSchema,
  doseSchema,
  sessionItemSchema,
  sessionPlanSchema,
  sessionRouteSchema,
} from '@/lib/schemas/session-plan'

const setsDose = { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 90 } as const
const holdDose = { kind: 'hold', holds: 3, holdSec: 30 } as const
const durationDose = { kind: 'duration', minutes: 30 } as const
const intervalsDose = { kind: 'intervals', rounds: 8, workSec: 20, restSec: 10 } as const
const circuitDose = {
  kind: 'circuit',
  rounds: 3,
  parts: [
    { id: 'p1', name: 'Squat', dose: setsDose },
    { id: 'p2', name: 'Plank', dose: holdDose },
  ],
} as const

const item = { id: 'i1', name: 'Push-up', dose: setsDose, cues: ['Elbows at 45°'] }
const route = { id: 'r1', name: 'Bodyweight', items: [item] }

function ok(schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown): boolean {
  return schema.safeParse(value).success
}

function repeat<T>(n: number, make: (i: number) => T): T[] {
  return Array.from({ length: n }, (_, i) => make(i))
}

describe('doseSchema — sets', () => {
  it('accepts a sets dose', () => {
    expect(ok(doseSchema, setsDose)).toBe(true)
  })

  it('accepts repsMax equal to repsMin', () => {
    expect(ok(doseSchema, { ...setsDose, repsMin: 10, repsMax: 10 })).toBe(true)
  })

  it('rejects repsMax below repsMin', () => {
    expect(ok(doseSchema, { ...setsDose, repsMin: 12, repsMax: 8 })).toBe(false)
  })

  it.each(['sets', 'repsMin', 'repsMax', 'restSec'] as const)('requires %s', (field) => {
    const dose: Record<string, unknown> = { ...setsDose }
    delete dose[field]
    expect(ok(doseSchema, dose)).toBe(false)
  })

  it.each([0, -1, 2.5])('rejects a non-positive-int sets count (%s)', (sets) => {
    expect(ok(doseSchema, { ...setsDose, sets })).toBe(false)
  })

  it('rejects an absurd sets count', () => {
    expect(ok(doseSchema, { ...setsDose, sets: 1000 })).toBe(false)
  })

  it('rejects an absurd rep count', () => {
    expect(ok(doseSchema, { ...setsDose, repsMin: 1, repsMax: 100000 })).toBe(false)
  })

  it('rejects an absurd rest period', () => {
    expect(ok(doseSchema, { ...setsDose, restSec: 100000 })).toBe(false)
  })
})

describe('doseSchema — hold', () => {
  it('accepts a hold dose without restSec', () => {
    expect(ok(doseSchema, holdDose)).toBe(true)
  })

  it('accepts a hold dose with restSec', () => {
    expect(ok(doseSchema, { ...holdDose, restSec: 15 })).toBe(true)
  })

  it.each(['holds', 'holdSec'] as const)('requires %s', (field) => {
    const dose: Record<string, unknown> = { ...holdDose }
    delete dose[field]
    expect(ok(doseSchema, dose)).toBe(false)
  })

  it('rejects a zero-second hold', () => {
    expect(ok(doseSchema, { ...holdDose, holdSec: 0 })).toBe(false)
  })

  it('rejects an absurd hold length', () => {
    expect(ok(doseSchema, { ...holdDose, holdSec: 100000 })).toBe(false)
  })
})

describe('doseSchema — duration', () => {
  it('accepts a duration dose without effort', () => {
    expect(ok(doseSchema, durationDose)).toBe(true)
  })

  it('accepts a duration dose with effort text', () => {
    expect(ok(doseSchema, { ...durationDose, effort: 'conversational pace' })).toBe(true)
  })

  it('requires minutes', () => {
    expect(ok(doseSchema, { kind: 'duration' })).toBe(false)
  })

  it('rejects more than a day of minutes', () => {
    expect(ok(doseSchema, { ...durationDose, minutes: 24 * 60 + 1 })).toBe(false)
  })

  it('rejects an over-long effort text', () => {
    expect(ok(doseSchema, { ...durationDose, effort: 'x'.repeat(1000) })).toBe(false)
  })
})

describe('doseSchema — intervals', () => {
  it('accepts an intervals dose', () => {
    expect(ok(doseSchema, intervalsDose)).toBe(true)
  })

  it('accepts optional work/rest effort', () => {
    expect(ok(doseSchema, { ...intervalsDose, workEffort: 'hard', restEffort: 'walk' })).toBe(true)
  })

  it.each(['rounds', 'workSec', 'restSec'] as const)('requires %s', (field) => {
    const dose: Record<string, unknown> = { ...intervalsDose }
    delete dose[field]
    expect(ok(doseSchema, dose)).toBe(false)
  })

  it('rejects an absurd round count', () => {
    expect(ok(doseSchema, { ...intervalsDose, rounds: 100000 })).toBe(false)
  })

  it('rejects an over-long workEffort', () => {
    expect(ok(doseSchema, { ...intervalsDose, workEffort: 'x'.repeat(1000) })).toBe(false)
  })
})

describe('doseSchema — circuit', () => {
  it('accepts a circuit of non-circuit parts', () => {
    expect(ok(doseSchema, circuitDose)).toBe(true)
  })

  it('accepts every non-circuit dose kind as a part', () => {
    const parts = [setsDose, holdDose, durationDose, intervalsDose].map((dose, i) => ({
      id: `p${i}`,
      name: `Part ${i}`,
      dose,
    }))
    expect(ok(doseSchema, { kind: 'circuit', rounds: 2, parts })).toBe(true)
  })

  it('rejects a circuit nested inside a circuit', () => {
    const nested = {
      kind: 'circuit',
      rounds: 2,
      parts: [{ id: 'p1', name: 'Inner', dose: circuitDose }],
    }
    expect(ok(doseSchema, nested)).toBe(false)
  })

  it('rejects an empty parts list', () => {
    expect(ok(doseSchema, { ...circuitDose, parts: [] })).toBe(false)
  })

  it('rejects too many parts', () => {
    const parts = repeat(100, (i) => ({ id: `p${i}`, name: `P${i}`, dose: durationDose }))
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(false)
  })

  it('rejects a part with an empty name', () => {
    expect(
      ok(doseSchema, { ...circuitDose, parts: [{ id: 'p1', name: '', dose: setsDose }] }),
    ).toBe(false)
  })

  it('rejects a part whose dose is itself invalid', () => {
    const parts = [{ id: 'p1', name: 'Squat', dose: { ...setsDose, repsMin: 12, repsMax: 8 } }]
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(false)
  })
})

describe('doseSchema — perSide and kind', () => {
  it.each([setsDose, holdDose, durationDose, intervalsDose, circuitDose])(
    'accepts perSide on a $kind dose',
    (dose) => {
      expect(ok(doseSchema, { ...dose, perSide: true })).toBe(true)
    },
  )

  it('accepts perSide on a circuit part dose', () => {
    const parts = [{ id: 'p1', name: 'Lunge', dose: { ...setsDose, perSide: true } }]
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(true)
  })

  it('rejects a non-boolean perSide', () => {
    expect(ok(doseSchema, { ...holdDose, perSide: 'yes' })).toBe(false)
  })

  it('rejects an unknown kind', () => {
    expect(ok(doseSchema, { kind: 'distance', km: 5 })).toBe(false)
  })
})

describe('sessionItemSchema', () => {
  it('accepts an item with cues and a variant', () => {
    expect(ok(sessionItemSchema, { ...item, variant: 'Incline push-up' })).toBe(true)
  })

  it('accepts an item with no cues', () => {
    expect(ok(sessionItemSchema, { ...item, cues: [] })).toBe(true)
  })

  it('models a yoga pose as a named hold', () => {
    expect(
      ok(sessionItemSchema, { id: 'y1', name: 'Downward Dog', dose: holdDose, cues: [] }),
    ).toBe(true)
  })

  it('rejects an empty id or name', () => {
    expect(ok(sessionItemSchema, { ...item, id: '' })).toBe(false)
    expect(ok(sessionItemSchema, { ...item, name: '' })).toBe(false)
  })

  it('rejects an over-long name', () => {
    expect(ok(sessionItemSchema, { ...item, name: 'x'.repeat(1000) })).toBe(false)
  })

  it('rejects too many cues', () => {
    expect(ok(sessionItemSchema, { ...item, cues: repeat(100, (i) => `cue ${i}`) })).toBe(false)
  })

  it('rejects an over-long cue', () => {
    expect(ok(sessionItemSchema, { ...item, cues: ['x'.repeat(1000)] })).toBe(false)
  })

  it('rejects an over-long variant', () => {
    expect(ok(sessionItemSchema, { ...item, variant: 'x'.repeat(1000) })).toBe(false)
  })

  it('requires cues', () => {
    const noCues: Record<string, unknown> = { ...item }
    delete noCues.cues
    expect(ok(sessionItemSchema, noCues)).toBe(false)
  })

  it('accepts the mark of an item a person set by hand', () => {
    expect(sessionItemSchema.parse({ ...item, edited: true })).toStrictEqual({
      ...item,
      edited: true,
    })
  })

  it('leaves an item without the mark as it is: absent means not edited', () => {
    expect(sessionItemSchema.parse(item)).not.toHaveProperty('edited')
  })

  it.each([false, null, 'true', 1])('rejects %j as the mark: it is true or absent', (edited) => {
    expect(ok(sessionItemSchema, { ...item, edited })).toBe(false)
  })
})

describe('sessionRouteSchema', () => {
  it('accepts a route with items', () => {
    expect(ok(sessionRouteSchema, route)).toBe(true)
  })

  it('rejects a route with no items', () => {
    expect(ok(sessionRouteSchema, { ...route, items: [] })).toBe(false)
  })

  it('rejects too many items', () => {
    const items = repeat(1000, (i) => ({ ...item, id: `i${i}` }))
    expect(ok(sessionRouteSchema, { ...route, items })).toBe(false)
  })

  it('rejects duplicate item ids within a route', () => {
    expect(ok(sessionRouteSchema, { ...route, items: [item, { ...item }] })).toBe(false)
  })
})

describe('sessionPlanSchema', () => {
  it('accepts a single-route plan', () => {
    expect(ok(sessionPlanSchema, { routes: [route] })).toBe(true)
  })

  it('accepts a two-route plan (Bodyweight or Weights)', () => {
    const weights = { id: 'r2', name: 'Weights', items: [{ ...item, name: 'Bench press' }] }
    expect(ok(sessionPlanSchema, { routes: [route, weights] })).toBe(true)
  })

  it('rejects a plan with no routes', () => {
    expect(ok(sessionPlanSchema, { routes: [] })).toBe(false)
  })

  it('rejects too many routes', () => {
    const routes = repeat(100, (i) => ({ ...route, id: `r${i}` }))
    expect(ok(sessionPlanSchema, { routes })).toBe(false)
  })

  it('rejects duplicate route ids', () => {
    expect(ok(sessionPlanSchema, { routes: [route, { ...route, name: 'Other' }] })).toBe(false)
  })
})

describe('checkInResultsSchema', () => {
  it('accepts an empty result list', () => {
    expect(ok(checkInResultsSchema, [])).toBe(true)
  })

  it('accepts a status-only result', () => {
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'skipped' }])).toBe(true)
  })

  it.each(['done', 'partial', 'skipped'] as const)('accepts status "%s"', (status) => {
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status }])).toBe(true)
  })

  it('rejects an unknown status', () => {
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'abandoned' }])).toBe(false)
  })

  it('accepts sets actuals with reps per set and free-text weight', () => {
    const actual = { kind: 'sets', reps: [10, 9, 8], weight: '25 lb' }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', actual }])).toBe(true)
  })

  it('rejects a numeric weight', () => {
    const actual = { kind: 'sets', reps: [10], weight: 25 }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', actual }])).toBe(false)
  })

  it('rejects an over-long weight', () => {
    const actual = { kind: 'sets', reps: [10], weight: 'x'.repeat(1000) }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', actual }])).toBe(false)
  })

  it('rejects too many sets of reps', () => {
    const actual = { kind: 'sets', reps: repeat(1000, () => 5) }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', actual }])).toBe(false)
  })

  it('rejects a fractional rep count', () => {
    const actual = { kind: 'sets', reps: [7.5] }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'partial', actual }])).toBe(false)
  })

  it('accepts hold actuals as seconds per hold', () => {
    const actual = { kind: 'hold', holdSec: [30, 25, 20] }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', actual }])).toBe(true)
  })

  it('accepts duration actuals', () => {
    const actual = { kind: 'duration', minutes: 25 }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'partial', actual }])).toBe(true)
  })

  it.each(['intervals', 'circuit'] as const)('accepts %s actuals as rounds completed', (kind) => {
    const actual = { kind, rounds: 6 }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'partial', actual }])).toBe(true)
  })

  it('rejects actuals missing their per-kind field', () => {
    const actual = { kind: 'duration' }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', actual }])).toBe(false)
  })

  it('rejects absurd actual values', () => {
    const actual = { kind: 'intervals', rounds: 100000 }
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', actual }])).toBe(false)
  })

  it('accepts a short note and rejects an over-long one', () => {
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', note: 'felt good' }])).toBe(
      true,
    )
    expect(
      ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', note: 'x'.repeat(10000) }]),
    ).toBe(false)
  })

  it('rejects an empty itemId', () => {
    expect(ok(checkInResultsSchema, [{ itemId: '', status: 'done' }])).toBe(false)
  })

  it('rejects duplicate itemIds', () => {
    const results = [
      { itemId: 'i1', status: 'done' },
      { itemId: 'i1', status: 'skipped' },
    ]
    expect(ok(checkInResultsSchema, results)).toBe(false)
  })

  it('rejects too many results', () => {
    const results = repeat(1000, (i) => ({ itemId: `i${i}`, status: 'done' }))
    expect(ok(checkInResultsSchema, results)).toBe(false)
  })
})

function actualOk(actual: unknown): boolean {
  return ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', actual }])
}

describe('unknown keys are rejected, never stripped', () => {
  const extra = { surprise: 1 }

  it.each([setsDose, holdDose, durationDose, intervalsDose, circuitDose])(
    'rejects an unknown key on a $kind dose',
    (dose) => {
      expect(ok(doseSchema, { ...dose, ...extra })).toBe(false)
    },
  )

  it('rejects an unknown key on a circuit part', () => {
    const parts = [{ ...circuitDose.parts[0], ...extra }]
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(false)
  })

  it('rejects an unknown key on a circuit part dose', () => {
    const parts = [{ id: 'p1', name: 'Squat', dose: { ...setsDose, ...extra } }]
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(false)
  })

  it('rejects an unknown key on an item', () => {
    expect(ok(sessionItemSchema, { ...item, ...extra })).toBe(false)
  })

  it('rejects an unknown key on a route', () => {
    expect(ok(sessionRouteSchema, { ...route, ...extra })).toBe(false)
  })

  it('rejects an unknown key on a plan', () => {
    expect(ok(sessionPlanSchema, { routes: [route], ...extra })).toBe(false)
  })

  it('rejects an unknown key on a result', () => {
    expect(ok(checkInResultsSchema, [{ itemId: 'i1', status: 'done', ...extra }])).toBe(false)
  })

  it.each([
    { kind: 'sets', reps: [5] },
    { kind: 'hold', holdSec: [30] },
    { kind: 'duration', minutes: 30 },
    { kind: 'intervals', rounds: 8 },
    { kind: 'circuit', rounds: 3 },
  ])('rejects an unknown key on a $kind actual', (actual) => {
    expect(actualOk({ ...actual, ...extra })).toBe(false)
  })

  it('rejects an unknown key on a circuit part result', () => {
    const parts = [{ partId: 'p1', actual: { kind: 'hold', holdSec: [30] }, ...extra }]
    expect(actualOk({ kind: 'circuit', rounds: 3, parts })).toBe(false)
  })

  it('rejects an unknown key inside a circuit part result actual', () => {
    const parts = [{ partId: 'p1', actual: { kind: 'hold', holdSec: [30], ...extra } }]
    expect(actualOk({ kind: 'circuit', rounds: 3, parts })).toBe(false)
  })
})

describe('planned load (weight)', () => {
  it('accepts a free-text weight on a sets dose', () => {
    expect(ok(doseSchema, { ...setsDose, weight: '25 lb' })).toBe(true)
  })

  it('rejects a numeric weight on a sets dose', () => {
    expect(ok(doseSchema, { ...setsDose, weight: 25 })).toBe(false)
  })

  it('rejects an empty or over-long weight on a sets dose', () => {
    expect(ok(doseSchema, { ...setsDose, weight: '' })).toBe(false)
    expect(ok(doseSchema, { ...setsDose, weight: 'x'.repeat(1000) })).toBe(false)
  })

  it('accepts a free-text weight on a hold actual', () => {
    expect(actualOk({ kind: 'hold', holdSec: [30, 30], weight: '10 kg vest' })).toBe(true)
  })

  it('rejects a numeric or over-long weight on a hold actual', () => {
    expect(actualOk({ kind: 'hold', holdSec: [30], weight: 10 })).toBe(false)
    expect(actualOk({ kind: 'hold', holdSec: [30], weight: 'x'.repeat(1000) })).toBe(false)
  })
})

describe('zero rest', () => {
  it('accepts restSec 0 on a sets dose', () => {
    expect(ok(doseSchema, { ...setsDose, restSec: 0 })).toBe(true)
  })

  it('accepts restSec 0 on a hold dose', () => {
    expect(ok(doseSchema, { ...holdDose, restSec: 0 })).toBe(true)
  })

  it('accepts restSec 0 on an intervals dose', () => {
    expect(ok(doseSchema, { ...intervalsDose, restSec: 0 })).toBe(true)
  })

  it('accepts restSec 0 between circuit rounds', () => {
    expect(ok(doseSchema, { ...circuitDose, restSec: 0 })).toBe(true)
  })

  it.each([setsDose, intervalsDose, { ...holdDose, restSec: 10 }, { ...circuitDose, restSec: 10 }])(
    'rejects a negative or fractional restSec on a $kind dose',
    (dose) => {
      expect(ok(doseSchema, { ...dose, restSec: -1 })).toBe(false)
      expect(ok(doseSchema, { ...dose, restSec: 1.5 })).toBe(false)
    },
  )
})

describe('fractional minutes', () => {
  it.each([1.5, 0.5, 0.25, 12.75])('accepts a %s-minute duration dose', (minutes) => {
    expect(ok(doseSchema, { ...durationDose, minutes })).toBe(true)
  })

  it('accepts the full-day cap and rejects anything beyond it', () => {
    expect(ok(doseSchema, { ...durationDose, minutes: 24 * 60 })).toBe(true)
    expect(ok(doseSchema, { ...durationDose, minutes: 24 * 60 + 0.5 })).toBe(false)
  })

  it.each([0, -1, 0.001])('rejects a %s-minute duration dose (below one second)', (minutes) => {
    expect(ok(doseSchema, { ...durationDose, minutes })).toBe(false)
  })

  it('rejects a non-finite duration dose', () => {
    expect(ok(doseSchema, { ...durationDose, minutes: Number.POSITIVE_INFINITY })).toBe(false)
    expect(ok(doseSchema, { ...durationDose, minutes: Number.NaN })).toBe(false)
  })

  it.each([0, 0.5, 1.5, 29.75])('accepts a %s-minute duration actual', (minutes) => {
    expect(actualOk({ kind: 'duration', minutes })).toBe(true)
  })

  it('rejects a negative or over-cap duration actual', () => {
    expect(actualOk({ kind: 'duration', minutes: -0.5 })).toBe(false)
    expect(actualOk({ kind: 'duration', minutes: 24 * 60 + 0.5 })).toBe(false)
  })
})

describe('circuit — rest, part ids and cues', () => {
  it('accepts an optional restSec between rounds', () => {
    expect(ok(doseSchema, { ...circuitDose, restSec: 60 })).toBe(true)
  })

  it('rejects an absurd restSec between rounds', () => {
    expect(ok(doseSchema, { ...circuitDose, restSec: 100000 })).toBe(false)
  })

  it('requires a part id', () => {
    const parts = [{ name: 'Squat', dose: setsDose }]
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(false)
  })

  it('rejects an empty or over-long part id', () => {
    expect(ok(doseSchema, { ...circuitDose, parts: [{ ...circuitDose.parts[0], id: '' }] })).toBe(
      false,
    )
    const longId = { ...circuitDose.parts[0], id: 'x'.repeat(1000) }
    expect(ok(doseSchema, { ...circuitDose, parts: [longId] })).toBe(false)
  })

  it('rejects duplicate part ids within a circuit', () => {
    const parts = [circuitDose.parts[0], { ...circuitDose.parts[1], id: circuitDose.parts[0].id }]
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(false)
  })

  it('accepts optional part cues', () => {
    const parts = [{ ...circuitDose.parts[0], cues: ['Knees out'] }, circuitDose.parts[1]]
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(true)
  })

  it('rejects too many or over-long part cues', () => {
    const many = { ...circuitDose.parts[0], cues: repeat(100, (i) => `cue ${i}`) }
    expect(ok(doseSchema, { ...circuitDose, parts: [many] })).toBe(false)
    const long = { ...circuitDose.parts[0], cues: ['x'.repeat(1000)] }
    expect(ok(doseSchema, { ...circuitDose, parts: [long] })).toBe(false)
  })
})

describe('circuit actual — per-part results', () => {
  const partResults = [
    { partId: 'p1', actual: { kind: 'sets', reps: [10, 10, 9] } },
    { partId: 'p2', actual: { kind: 'hold', holdSec: [30, 30, 25] } },
  ]

  it('accepts rounds alone', () => {
    expect(actualOk({ kind: 'circuit', rounds: 3 })).toBe(true)
  })

  it('accepts rounds plus per-part results', () => {
    expect(actualOk({ kind: 'circuit', rounds: 3, parts: partResults })).toBe(true)
  })

  it.each([
    { kind: 'sets', reps: [5], weight: '25 lb' },
    { kind: 'hold', holdSec: [20, 20] },
    { kind: 'duration', minutes: 1.5 },
    { kind: 'intervals', rounds: 4 },
  ])('accepts a $kind part actual', (actual) => {
    expect(actualOk({ kind: 'circuit', rounds: 1, parts: [{ partId: 'p1', actual }] })).toBe(true)
  })

  it('rejects a circuit actual nested in a part result', () => {
    const parts = [{ partId: 'p1', actual: { kind: 'circuit', rounds: 1 } }]
    expect(actualOk({ kind: 'circuit', rounds: 3, parts })).toBe(false)
  })

  it('rejects a part result without a tagged actual', () => {
    expect(actualOk({ kind: 'circuit', rounds: 3, parts: [{ partId: 'p1' }] })).toBe(false)
    const untagged = [{ partId: 'p1', actual: { reps: [5] } }]
    expect(actualOk({ kind: 'circuit', rounds: 3, parts: untagged })).toBe(false)
  })

  it('rejects an empty partId', () => {
    const parts = [{ partId: '', actual: { kind: 'intervals', rounds: 1 } }]
    expect(actualOk({ kind: 'circuit', rounds: 3, parts })).toBe(false)
  })

  it('rejects duplicate partIds', () => {
    const parts = [partResults[0], { ...partResults[1], partId: 'p1' }]
    expect(actualOk({ kind: 'circuit', rounds: 3, parts })).toBe(false)
  })

  it('rejects too many part results', () => {
    const parts = repeat(100, (i) => ({
      partId: `p${i}`,
      actual: { kind: 'intervals', rounds: 1 },
    }))
    expect(actualOk({ kind: 'circuit', rounds: 3, parts })).toBe(false)
  })
})

describe('hold actual — per-side values', () => {
  const MAX_HOLDS = 20

  it('accepts twice the hold cap (left then right, alternating)', () => {
    expect(actualOk({ kind: 'hold', holdSec: repeat(MAX_HOLDS * 2, () => 30) })).toBe(true)
  })

  it('rejects more than twice the hold cap', () => {
    expect(actualOk({ kind: 'hold', holdSec: repeat(MAX_HOLDS * 2 + 1, () => 30) })).toBe(false)
  })
})

describe('spec examples', () => {
  it('parses "3 sets of 5 to 8, rest 90 s"', () => {
    const dose = { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 }
    expect(doseSchema.parse(dose)).toEqual(dose)
  })

  it('parses "2 holds of 30 s each side" and its left/right actual', () => {
    const dose = { kind: 'hold', holds: 2, holdSec: 30, perSide: true }
    expect(doseSchema.parse(dose)).toEqual(dose)
    // Left then right, alternating: L1, R1, L2, R2.
    expect(actualOk({ kind: 'hold', holdSec: [30, 28, 30, 25] })).toBe(true)
  })

  it('parses "30 min at a conversational pace"', () => {
    const dose = { kind: 'duration', minutes: 30, effort: 'conversational pace' }
    expect(doseSchema.parse(dose)).toEqual(dose)
  })

  it('parses "8 rounds: 30 s hard, 90 s easy"', () => {
    const dose = {
      kind: 'intervals',
      rounds: 8,
      workSec: 30,
      restSec: 90,
      workEffort: 'hard',
      restEffort: 'easy',
    }
    expect(doseSchema.parse(dose)).toEqual(dose)
  })

  it('parses "30 s plank, 20 s each side, 3 rounds" as a circuit with a per-side hold part', () => {
    const dose = {
      kind: 'circuit',
      rounds: 3,
      parts: [
        { id: 'plank', name: 'Plank', dose: { kind: 'hold', holds: 1, holdSec: 30 } },
        {
          id: 'side-plank',
          name: 'Side plank',
          dose: { kind: 'hold', holds: 1, holdSec: 20, perSide: true },
          cues: ['Hips stacked'],
        },
      ],
    }
    expect(doseSchema.parse(dose)).toEqual(dose)
    const actual = {
      kind: 'circuit',
      rounds: 3,
      parts: [
        { partId: 'plank', actual: { kind: 'hold', holdSec: [30, 30, 30] } },
        { partId: 'side-plank', actual: { kind: 'hold', holdSec: [20, 20, 20, 18, 15, 15] } },
      ],
    }
    expect(actualOk(actual)).toBe(true)
  })

  it('parses a Bodyweight/Weights two-route plan with a weight on the Weights route', () => {
    const plan = {
      routes: [
        {
          id: 'bodyweight',
          name: 'Bodyweight',
          items: [
            {
              id: 'push',
              name: 'Push-up',
              dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 },
              cues: [],
              variant: 'Incline push-up',
            },
          ],
        },
        {
          id: 'weights',
          name: 'Weights',
          items: [
            {
              id: 'press',
              name: 'Dumbbell press',
              dose: {
                kind: 'sets',
                sets: 3,
                repsMin: 5,
                repsMax: 5,
                restSec: 120,
                weight: '25 lb',
              },
              cues: ['Feet planted'],
            },
          ],
        },
      ],
    }
    expect(sessionPlanSchema.parse(plan)).toEqual(plan)
  })

  it('parses yoga as named poses with holds', () => {
    const plan = {
      routes: [
        {
          id: 'yoga',
          name: 'Yoga',
          items: [
            {
              id: 'down-dog',
              name: 'Downward Dog',
              dose: { kind: 'hold', holds: 1, holdSec: 60 },
              cues: [],
            },
            {
              id: 'warrior-2',
              name: 'Warrior II',
              dose: { kind: 'hold', holds: 1, holdSec: 30, perSide: true, restSec: 0 },
              cues: ['Front knee over ankle'],
            },
            {
              id: 'child',
              name: "Child's pose",
              dose: { kind: 'hold', holds: 1, holdSec: 90 },
              cues: [],
            },
          ],
        },
      ],
    }
    expect(sessionPlanSchema.parse(plan)).toEqual(plan)
  })

  it('parses reading 30 min', () => {
    const plan = {
      routes: [
        {
          id: 'read',
          name: 'Reading',
          items: [{ id: 'book', name: 'Read', dose: { kind: 'duration', minutes: 30 }, cues: [] }],
        },
      ],
    }
    expect(sessionPlanSchema.parse(plan)).toEqual(plan)
  })

  it('parses a 90-second duration as 1.5 minutes', () => {
    const dose = { kind: 'duration', minutes: 90 / 60 }
    expect(doseSchema.parse(dose)).toEqual({ kind: 'duration', minutes: 1.5 })
  })
})

describe('sets actual — per-side values', () => {
  const MAX_SETS = 20

  it('accepts twice the set cap (left then right, alternating)', () => {
    expect(actualOk({ kind: 'sets', reps: repeat(MAX_SETS * 2, () => 8) })).toBe(true)
  })

  it('rejects more than twice the set cap', () => {
    expect(actualOk({ kind: 'sets', reps: repeat(MAX_SETS * 2 + 1, () => 8) })).toBe(false)
  })
})
