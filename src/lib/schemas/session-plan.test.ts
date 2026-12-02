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
    { name: 'Squat', dose: setsDose },
    { name: 'Plank', dose: holdDose },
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
      name: `Part ${i}`,
      dose,
    }))
    expect(ok(doseSchema, { kind: 'circuit', rounds: 2, parts })).toBe(true)
  })

  it('rejects a circuit nested inside a circuit', () => {
    const nested = { kind: 'circuit', rounds: 2, parts: [{ name: 'Inner', dose: circuitDose }] }
    expect(ok(doseSchema, nested)).toBe(false)
  })

  it('rejects an empty parts list', () => {
    expect(ok(doseSchema, { ...circuitDose, parts: [] })).toBe(false)
  })

  it('rejects too many parts', () => {
    const parts = repeat(100, (i) => ({ name: `P${i}`, dose: durationDose }))
    expect(ok(doseSchema, { ...circuitDose, parts })).toBe(false)
  })

  it('rejects a part with an empty name', () => {
    expect(ok(doseSchema, { ...circuitDose, parts: [{ name: '', dose: setsDose }] })).toBe(false)
  })

  it('rejects a part whose dose is itself invalid', () => {
    const parts = [{ name: 'Squat', dose: { ...setsDose, repsMin: 12, repsMax: 8 } }]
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
    const parts = [{ name: 'Lunge', dose: { ...setsDose, perSide: true } }]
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
