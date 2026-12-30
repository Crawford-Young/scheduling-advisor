import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PUSH_UP_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import {
  doseSchema,
  sessionItemSchema,
  type CheckInActual,
  type CheckInResult,
  type CheckInStatus,
  type Dose,
  type SessionItem,
  type SessionRoute,
} from '@/lib/schemas/session-plan'
import { BODYWEIGHT_LADDERS } from './bodyweight-ladders'
import {
  hasAmounts,
  isNoHarder,
  isRecorded,
  isWithinOneStep,
  progressItem,
  progressRoute,
  STEPPED_DOSE_FIELDS,
  weightWithAmount,
} from './session-progression'

type SetsDose = Extract<Dose, { kind: 'sets' }>

const OLD_CUES = ['Keep the old cue']

function item(dose: Dose, extra: Partial<SessionItem> = {}): SessionItem {
  return { id: 'it', name: 'Invented move', dose, cues: [...OLD_CUES], ...extra }
}

function sets(overrides: Partial<SetsDose> = {}): SetsDose {
  return { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 60, ...overrides }
}

function hold(holdSec: number, extra: { readonly perSide?: boolean } = {}): Dose {
  return { kind: 'hold', holds: 2, holdSec, restSec: 30, ...extra }
}

function duration(minutes: number): Dose {
  return { kind: 'duration', minutes, effort: 'easy' }
}

function intervals(rounds: number): Dose {
  return { kind: 'intervals', rounds, workSec: 30, restSec: 30 }
}

function result(actual: CheckInActual, status: CheckInStatus = 'done'): CheckInResult {
  return { itemId: 'it', status, actual }
}

function reps(values: number[], weight?: string, status: CheckInStatus = 'done'): CheckInResult {
  return result({ kind: 'sets', reps: values, ...(weight === undefined ? {} : { weight }) }, status)
}

function held(values: number[], status: CheckInStatus = 'done'): CheckInResult {
  return result({ kind: 'hold', holdSec: values }, status)
}

function ran(minutes: number, status: CheckInStatus = 'done'): CheckInResult {
  return result({ kind: 'duration', minutes }, status)
}

function rounds(count: number, status: CheckInStatus = 'done'): CheckInResult {
  return result({ kind: 'intervals', rounds: count }, status)
}

/** The same item in each session of the week: this one's, then one per dose. */
function weekWith(subject: SessionItem, ...doses: Dose[]): readonly SessionItem[] {
  return [subject, ...doses.map((dose) => ({ ...subject, dose }))]
}

/** The progressed item, checked to be one the plan schema accepts. */
function next(
  subject: SessionItem,
  outcome: CheckInResult | undefined,
  week: readonly SessionItem[] = [subject],
): SessionItem {
  const out = progressItem(subject, outcome, week)
  expect(sessionItemSchema.safeParse(out).success).toBe(true)
  return out
}

function expectRepeat(
  subject: SessionItem,
  outcome: CheckInResult | undefined,
  week: readonly SessionItem[] = [subject],
): void {
  expect(progressItem(subject, outcome, week)).toBe(subject)
}

/** Only the dose moved. */
function expectDose(
  subject: SessionItem,
  outcome: CheckInResult,
  dose: Dose,
  week: readonly SessionItem[] = [subject],
): void {
  expect(next(subject, outcome, week)).toStrictEqual({ ...subject, dose })
}

describe('progressItem: when it repeats', () => {
  const planned = item(hold(30))

  it('with no result', () => {
    expectRepeat(planned, undefined)
  })

  it('when the item was skipped, whatever was recorded', () => {
    expectRepeat(planned, held([60, 60], 'skipped'))
    expectRepeat(planned, held([1, 1], 'skipped'))
    expectRepeat(planned, { itemId: 'it', status: 'skipped' })
  })

  it('with no actual, done or partial', () => {
    expectRepeat(planned, { itemId: 'it', status: 'done' })
    expectRepeat(planned, { itemId: 'it', status: 'partial' })
  })

  it('with an actual of another kind', () => {
    expectRepeat(planned, rounds(9))
    expectRepeat(planned, ran(0))
    expectRepeat(item(sets()), held([99, 99, 99]))
  })

  it('for a circuit, always: met, partial or far short', () => {
    const circuit = item({
      kind: 'circuit',
      rounds: 3,
      parts: [{ id: 'p', name: 'Part', dose: hold(20) as never }],
    })
    expectRepeat(circuit, result({ kind: 'circuit', rounds: 3 }))
    expectRepeat(circuit, result({ kind: 'circuit', rounds: 5 }))
    expectRepeat(circuit, result({ kind: 'circuit', rounds: 1 }, 'partial'))
    expectRepeat(circuit, result({ kind: 'circuit', rounds: 0 }))
  })

  it('never raises a partial, whatever its numbers', () => {
    expectRepeat(item(sets({ weight: '20 lb' })), reps([12, 12, 12], '20 lb', 'partial'))
    expectRepeat(planned, held([90, 90], 'partial'))
    expectRepeat(item(duration(20)), ran(60, 'partial'))
    expectRepeat(item(intervals(5)), rounds(9, 'partial'))
  })
})

describe('progressItem: met and missed thresholds', () => {
  it('is met only when every value reaches its minimum', () => {
    const planned = item(hold(30))
    expectDose(planned, held([30, 30]), hold(33))
    expectRepeat(planned, held([60, 29]))
  })

  it('counts the total: 75% of the planned minimum repeats, under it goes down (sets)', () => {
    const planned = item(sets({ weight: '30 lb' }))
    // Planned minimum total 3 x 8 = 24; 75% is 18.
    expectRepeat(planned, reps([6, 6, 6], '30 lb'))
    expectDose(planned, reps([6, 6, 5], '30 lb'), sets({ weight: '27.5 lb' }))
    expectDose(planned, reps([6, 6, 5], '30 lb', 'partial'), sets({ weight: '27.5 lb' }))
  })

  it('takes the total, not each value: one empty hold can still repeat', () => {
    const planned = item({ kind: 'hold', holds: 4, holdSec: 20 })
    expectRepeat(planned, held([20, 20, 20, 0]))
  })

  it('doubles the planned total for a per-side dose and counts every value', () => {
    const planned = item(hold(20, { perSide: true }))
    // 2 holds x 2 sides x 20 s = 80; 75% is 60.
    expectRepeat(planned, held([20, 20, 20, 0]))
    expectDose(planned, held([20, 20, 19, 0]), hold(18, { perSide: true }))
    expectDose(planned, held([20, 20, 20, 20]), hold(22, { perSide: true }))
    expectRepeat(planned, held([40, 19, 40, 40]))
  })

  it('needs every side of every per-side set at the top before going up', () => {
    const planned = item(sets({ sets: 2, perSide: true, weight: '30 lb' }))
    expectDose(
      planned,
      reps([10, 10, 10, 10], '30 lb'),
      sets({ sets: 2, perSide: true, weight: '32.5 lb' }),
    )
    expectRepeat(planned, reps([10, 10, 10, 9], '30 lb'))
  })
})

describe('progressItem: weighted sets going up', () => {
  const TOPPED = [10, 10, 10]

  it('repeats when met but not every value reached the top of the range', () => {
    const planned = item(sets({ weight: '30 lb' }))
    expectRepeat(planned, reps([10, 10, 9], '30 lb'))
    expectRepeat(planned, reps([8, 8, 8], '30 lb'))
  })

  it.each([
    ['30 lb', '32.5 lb'],
    ['47.5 lb', '50 lb'],
    ['50 lb', '55 lb'],
    ['100 lbs', '105 lbs'],
    ['10 lb', '12.5 lb'],
    ['12 kg', '13 kg'],
    ['24 kg', '25 kg'],
    ['25 kg', '27.5 kg'],
    ['4 kg', '5 kg'],
    ['2 × 12 kg', '2 × 13 kg'],
    ['2 x 12 kg', '2 x 13 kg'],
    ['2x12kg', '2x13kg'],
    ['12 kg each', '13 kg each'],
    ['2 × 30 LB', '2 × 32.5 LB'],
    ['30LBS', '32.5LBS'],
    ['12 KGS', '13 KGS'],
  ])('steps %s to %s, keeping the rest of the text and the rep range', (logged, expected) => {
    expectDose(item(sets({ weight: logged })), reps(TOPPED, logged), sets({ weight: expected }))
  })

  it('steps from the PLANNED weight, whatever heavier weight was logged', () => {
    const planned = item(sets({ weight: '20 lb' }))
    expectDose(planned, reps(TOPPED, '20 lb'), sets({ weight: '22.5 lb' }))
    expectDose(planned, reps(TOPPED, '25 lb'), sets({ weight: '22.5 lb' }))
    // A typo never reaches the plan.
    expectDose(planned, reps(TOPPED, '100 lb'), sets({ weight: '22.5 lb' }))
  })

  it("keeps the planned weight's own text, not the logged one's", () => {
    const planned = item(sets({ weight: '2 × 12 kg each' }))
    expectDose(planned, reps(TOPPED, '2x14KG'), sets({ weight: '2 × 13 kg each' }))
  })

  it('repeats when lighter than planned was lifted: just under it, or half', () => {
    const planned = item(sets({ weight: '40 lb' }))
    expectRepeat(planned, reps(TOPPED, '39.5 lb'))
    expectRepeat(planned, reps(TOPPED, '20 lb'))
    expectDose(planned, reps(TOPPED, '40 lb'), sets({ weight: '42.5 lb' }))
  })

  it('repeats when the logged text cannot be read against a planned weight', () => {
    const planned = item(sets({ weight: '30 lb' }))
    expectRepeat(planned, reps(TOPPED, 'the usual'))
    expectRepeat(planned, reps(TOPPED, 'Bodyweight'))
  })

  it.each(['red band', '20 lb per hand'])(
    'repeats a planned weight it cannot read, whatever was logged: %s',
    (weight) => {
      expectRepeat(item(sets({ weight })), reps(TOPPED, '20 lb'))
    },
  )

  it.each(['20 lb', '2 × 12 kg', '1000 lb', '3 kg'])(
    'plans the logged %s itself when no weight was planned, with no step on top',
    (weight) => {
      expectDose(item(sets()), reps(TOPPED, weight), sets({ weight }))
      expectDose(item(sets({ weight: 'bodyweight' })), reps(TOPPED, weight), sets({ weight }))
    },
  )

  it('plans a logged weight from the minimum reps in every set, and only when done', () => {
    const planned = item(sets())
    expectDose(planned, reps([8, 8, 8], '20 lb'), sets({ weight: '20 lb' }))
    expectRepeat(planned, reps([10, 10, 7], '20 lb'))
    expectRepeat(planned, reps([10, 10], '20 lb'))
    expectRepeat(planned, reps(TOPPED, '20 lb', 'partial'))
  })

  it.each(['red band', '45', 'Bodyweight plus'])(
    'plans nothing from %s when no weight was planned',
    (logged) => {
      expectRepeat(item(sets()), reps(TOPPED, logged))
    },
  )

  it("reads a logged number without a unit in the planned weight's unit", () => {
    const pounds = item(sets({ weight: '30 lb' }))
    expectDose(pounds, reps(TOPPED, '30'), sets({ weight: '32.5 lb' }))
    expectDose(pounds, reps(TOPPED, ' 30.5 '), sets({ weight: '32.5 lb' }))
    expectRepeat(pounds, reps(TOPPED, '29.5'))
    const pair = item(sets({ weight: '2 × 12 kg' }))
    expectDose(pair, reps(TOPPED, '12'), sets({ weight: '2 × 13 kg' }))
    expectRepeat(pair, reps(TOPPED, '11'))
  })

  it.each(['30,5', '30,5 lb', '30.5'])('reads %s, logged with either decimal mark', (logged) => {
    expectDose(item(sets({ weight: '30 lb' })), reps(TOPPED, logged), sets({ weight: '32.5 lb' }))
  })

  it('starts from a weight logged with a comma when none was planned', () => {
    expectDose(item(sets()), reps(TOPPED, '22,5 lb'), sets({ weight: '22.5 lb' }))
  })

  it('does not guess at a logged weight that reads two ways', () => {
    expectRepeat(item(sets({ weight: '30 lb' })), reps(TOPPED, '30,500'))
  })

  it('repeats when a weight was planned but none logged', () => {
    expectRepeat(item(sets({ weight: '30 lb' })), reps(TOPPED))
  })

  it.each(['9 lb', '3 kg'])('repeats %s: the step is over a quarter of it', (weight) => {
    expectRepeat(item(sets({ weight })), reps(TOPPED, weight))
  })

  it.each(['red band', '30', 'about 30 lb', '30 lb + band', '30 stone', '2 × 12 kg plus vest'])(
    'repeats a weight it cannot read: %s',
    (weight) => {
      expectRepeat(item(sets({ weight })), reps(TOPPED, weight))
    },
  )
})

describe('progressItem: bodyweight sets move up a ladder', () => {
  const TOPPED = [10, 10, 10]

  function cuesOf(name: string): readonly string[] {
    const rung = BODYWEIGHT_LADDERS.flat().find((candidate) => candidate.name === name)
    return rung!.cues
  }

  function expectMove(subject: SessionItem, to: string, outcome = reps(TOPPED)): void {
    const out = next(subject, outcome)
    expect(out.variant).toBe(to)
    expect(out.cues).toEqual(cuesOf(to))
    expect(out).not.toHaveProperty('diagram')
    expect(out.id).toBe(subject.id)
    expect(out.name).toBe(subject.name)
    expect(out.dose).toStrictEqual(subject.dose)
  }

  it.each([
    ['Wall push-up', 'Incline push-up'],
    ['Incline push-up', 'Knee push-up'],
    ['Knee push-up', 'Push-up'],
    ['Push-up', 'Close-grip push-up'],
    ['Close-grip push-up', 'Decline push-up'],
    ['Chair squat', 'Bodyweight squat'],
    ['Bodyweight squat', 'Pause squat'],
    ['Band-assisted pull-up', 'Negative pull-up'],
    ['Negative pull-up', 'Chin-up'],
    ['Chin-up', 'Pull-up'],
    ['Incline row', 'Inverted row'],
    ['Inverted row', 'Feet-elevated row'],
    ['Glute bridge', 'Feet-elevated glute bridge'],
    ['Bench dip', 'Parallel bar dip'],
  ])('%s moves to %s with its own cues and no diagram', (from, to) => {
    expectMove(item(sets(), { name: from, diagram: PUSH_UP_DIAGRAM }), to)
  })

  it.each([
    ['PUSH UPS', 'Close-grip push-up'],
    ['push-ups', 'Close-grip push-up'],
    ['Band assisted pull ups', 'Negative pull-up'],
    ['glute bridges', 'Feet-elevated glute bridge'],
    ['Bodyweight squats', 'Pause squat'],
  ])('matches the name %s whatever its case, hyphens or plural', (name, to) => {
    expectMove(item(sets(), { name }), to)
  })

  it('matches the variant over the name when there is one', () => {
    expectMove(item(sets(), { name: 'Push-up', variant: 'wall push ups' }), 'Incline push-up')
  })

  it('repeats a variant it does not know, without falling back to the name', () => {
    expectRepeat(item(sets(), { name: 'Push-up', variant: 'Archer press' }), reps(TOPPED))
  })

  it.each([
    'Decline push-up',
    'Pause squat',
    'Pull-up',
    'Feet-elevated row',
    'Feet-elevated glute bridge',
    'Parallel bar dip',
  ])('repeats on the last rung: %s', (name) => {
    expectRepeat(item(sets(), { name }), reps(TOPPED))
  })

  it.each(['Bear crawl', 'Squat', 'Squats'])('repeats a move on no ladder: %s', (name) => {
    expectRepeat(item(sets(), { name }), reps(TOPPED))
    expectRepeat(item(sets(), { name }), reps([2, 2, 2]))
  })

  it('treats the weight "bodyweight" as none', () => {
    const planned = item(sets({ weight: 'Bodyweight' }), { name: 'Push-up' })
    expectMove(planned, 'Close-grip push-up', reps(TOPPED, 'bodyweight'))
    expectMove(planned, 'Close-grip push-up', reps(TOPPED))
  })

  it('a logged weight makes it weighted: that weight is planned, the move stays', () => {
    const planned = item(sets(), { name: 'Push-up' })
    expectDose(planned, reps(TOPPED, '20 lb'), sets({ weight: '20 lb' }))
  })

  it('repeats below the top of the range', () => {
    const planned = item(sets(), { name: 'Push-up' })
    expectRepeat(planned, reps([10, 10, 9]))
    expectMove(planned, 'Close-grip push-up')
  })

  it('moves up only when the whole week was on the same variant', () => {
    const planned = item(sets(), { name: 'Push-up', variant: 'Close-grip push-up' })
    const started = item(sets(), { name: 'Push-up' })
    const sameMove = { ...planned, dose: sets({ sets: 5 }) }

    expectRepeat(planned, reps(TOPPED), [planned, started])
    expectRepeat(planned, reps(TOPPED), [sameMove, started, planned])
    expect(next(planned, reps(TOPPED), [planned, sameMove]).variant).toBe('Decline push-up')
  })

  describe('and down one rung when badly missed', () => {
    const MISSED = [2, 2, 2]

    it.each([
      ['Incline push-up', 'Wall push-up'],
      ['Push-up', 'Knee push-up'],
      ['Decline push-up', 'Close-grip push-up'],
      ['Bodyweight squats', 'Chair squat'],
      ['Pull-up', 'Chin-up'],
      ['Feet-elevated row', 'Inverted row'],
      ['Feet-elevated glute bridge', 'Glute bridge'],
      ['Parallel bar dip', 'Bench dip'],
    ])('%s moves to %s with its own cues and no diagram', (from, to) => {
      const planned = item(sets(), { name: from, diagram: PUSH_UP_DIAGRAM })
      expectMove(planned, to, reps(MISSED))
      expectMove(planned, to, reps(MISSED, 'bodyweight', 'partial'))
    })

    it('from the variant over the name', () => {
      const planned = item(sets(), { name: 'Push-up', variant: 'Close-grip push-up' })
      expectMove(planned, 'Push-up', reps(MISSED))
    })

    it('from 75% of the planned total it repeats', () => {
      const planned = item(sets(), { name: 'Push-up' })
      // Planned minimum total 24; 75% is 18.
      expectRepeat(planned, reps([6, 6, 6]))
      expectMove(planned, 'Knee push-up', reps([6, 6, 5]))
    })

    it('repeats the first rung of each ladder and a move on none', () => {
      for (const [first] of BODYWEIGHT_LADDERS) {
        expectRepeat(item(sets(), { name: first!.name }), reps(MISSED))
      }
      expectRepeat(item(sets(), { name: 'Bear crawl' }), reps(MISSED))
      expectRepeat(item(sets(), { name: 'Push-up', variant: 'Archer press' }), reps(MISSED))
      expectMove(item(sets(), { name: 'Push-up' }), 'Knee push-up', reps(MISSED))
    })

    it('whatever variant the rest of the week was on', () => {
      const planned = item(sets(), { name: 'Push-up', variant: 'Close-grip push-up' })
      const week = [planned, item(sets(), { name: 'Push-up' })]
      expect(next(planned, reps(MISSED), week).variant).toBe('Push-up')
    })
  })
})

describe('progressItem: hold', () => {
  it.each([
    [30, 33],
    [45, 49],
    [15, 16],
    [5, 6],
    [4, 5],
  ])('adds a whole-second tenth, at least 1 s: %i -> %i', (from, to) => {
    expectDose(item(hold(from)), held([from, from]), hold(to))
  })

  it('repeats when the step is over a quarter of the value', () => {
    expectRepeat(item(hold(3)), held([3, 3]))
  })

  it('repeats rather than pass the longest hold a plan takes', () => {
    expectRepeat(item(hold(3600)), held([3600, 3600]))
    expectRepeat(item(hold(3500)), held([3500, 3500]))
  })
})

describe('progressItem: duration', () => {
  it.each([
    [20, 22],
    [25, 27],
    [10, 11],
    [9, 9.75],
    [5, 5.5],
    [2, 2.25],
    [1.5, 1.75],
    [1, 1.25],
  ])('adds its step: %f -> %f minutes', (from, to) => {
    expectDose(item(duration(from)), ran(from), duration(to))
  })

  it('repeats when the step is over a quarter of the value', () => {
    expectRepeat(item(duration(0.75)), ran(0.75))
  })

  it('repeats when a little short, and rather than pass the longest duration', () => {
    expectRepeat(item(duration(20)), ran(19))
    expectRepeat(item(duration(1400)), ran(1400))
  })

  it('counts 75% of the planned minutes as a repeat', () => {
    expectRepeat(item(duration(20)), ran(15))
    expectDose(item(duration(20)), ran(14.75), duration(18))
  })
})

describe('progressItem: intervals', () => {
  it('adds one round', () => {
    expectDose(item(intervals(8)), rounds(8), intervals(9))
    expectDose(item(intervals(2)), rounds(3), intervals(3))
  })

  it('repeats rather than pass the most rounds a plan takes', () => {
    expectRepeat(item(intervals(100)), rounds(100))
  })
})

describe('progressItem: the weekly cap on the way up', () => {
  const TOPPED = [10, 10, 10]

  it('holds a value already one step above the smallest of the week', () => {
    const plank = item(hold(33))
    const run = item(duration(22))
    const sprints = item(intervals(6))
    expectRepeat(plank, held([33, 33]), weekWith(plank, hold(30)))
    expectRepeat(run, ran(22), weekWith(run, duration(20)))
    expectRepeat(sprints, rounds(6), weekWith(sprints, intervals(5)))
  })

  it('goes no further than one step above the smallest of the week', () => {
    const plank = item(hold(31))
    const run = item(duration(21))
    expectDose(plank, held([31, 31]), hold(33), weekWith(plank, hold(30)))
    expectDose(run, ran(21), duration(22), weekWith(run, duration(20)))
  })

  it('takes the smallest of several, wherever it stands', () => {
    const plank = item(hold(33))
    expectRepeat(plank, held([33, 33]), weekWith(plank, hold(40), hold(30), hold(36)))
    expectRepeat(plank, held([33, 33]), [...weekWith(plank, hold(40), hold(30))].reverse())
    expectDose(plank, held([33, 33]), hold(36), weekWith(plank, hold(40), hold(36)))
  })

  it('never lowers the planned value, however small the week', () => {
    const plank = item(hold(60))
    expectRepeat(plank, held([60, 60]), weekWith(plank, hold(30)))
  })

  it('takes a full step when the rest of the week was the same, or larger', () => {
    const plank = item(hold(30))
    const sprints = item(intervals(6))
    expectDose(plank, held([30, 30]), hold(33), weekWith(plank, hold(30)))
    expectDose(plank, held([30, 30]), hold(33), weekWith(plank, hold(90)))
    expectDose(sprints, rounds(6), intervals(7), weekWith(sprints, intervals(6)))
  })

  it('ignores a session that planned another kind of dose', () => {
    const plank = item(hold(33))
    expectDose(plank, held([33, 33]), hold(36), weekWith(plank, intervals(1), sets()))
  })

  it('holds a weight to one step above the lightest of the week', () => {
    const press = (weight: string): SessionItem => item(sets({ weight }))
    const topped = (weight: string, ...others: string[]) =>
      next(
        press(weight),
        reps(TOPPED, weight),
        weekWith(press(weight), ...others.map((other) => sets({ weight: other }))),
      ).dose

    expect(topped('22.5 lb', '20 lb')).toEqual(sets({ weight: '22.5 lb' }))
    expect(topped('21 lb', '40 lb', '20 lb')).toEqual(sets({ weight: '22.5 lb' }))
    expect(topped('50 lb', '20 lb')).toEqual(sets({ weight: '50 lb' }))
    expect(topped('22.5 lb', '22.5 lb')).toEqual(sets({ weight: '25 lb' }))
    expect(topped('22.5 lb', '40 lb')).toEqual(sets({ weight: '25 lb' }))
  })

  it("compares weights across units and keeps the item's own unit and text", () => {
    const planned = item(sets({ weight: '2 × 45 lb' }))
    const outcome = reps(TOPPED, '2 × 45 lb')
    // 15 kg is 33 lb, 30 kg is 66 lb.
    expectRepeat(planned, outcome, weekWith(planned, sets({ weight: '15 kg' })))
    expectDose(
      planned,
      outcome,
      sets({ weight: '2 × 47.5 lb' }),
      weekWith(planned, sets({ weight: '30 kg' })),
    )
  })

  it("repeats when the week's limit is in the other unit, just over it and not just under", () => {
    const planned = item(sets({ weight: '45 lb' }))
    const outcome = reps(TOPPED, '45 lb')
    // One step above 20 kg is 21 kg, 46.3 lb: under the 47.5 lb the step gives.
    expectRepeat(planned, outcome, weekWith(planned, sets({ weight: '20 kg' })))
    // One step above 21 kg is 22 kg, 48.5 lb.
    expectDose(
      planned,
      outcome,
      sets({ weight: '47.5 lb' }),
      weekWith(planned, sets({ weight: '21 kg' })),
    )
    // And a plan in kilograms beside pounds: one step above 20 lb is 10.2 kg.
    const metric = item(sets({ weight: '10 kg' }))
    expectRepeat(metric, reps(TOPPED, '10 kg'), weekWith(metric, sets({ weight: '20 lb' })))
  })

  it('ignores a session whose weight cannot be read, or that has none', () => {
    const planned = item(sets({ weight: '30 lb' }))
    const others = [sets({ weight: 'red band' }), sets({ weight: 'bodyweight' }), sets(), hold(5)]
    expectDose(
      planned,
      reps(TOPPED, '30 lb'),
      sets({ weight: '32.5 lb' }),
      weekWith(planned, ...others),
    )
    expectRepeat(
      planned,
      reps(TOPPED, '30 lb'),
      weekWith(planned, ...others, sets({ weight: '27.5 lb' })),
    )
  })
})

describe('progressItem: badly missed goes down', () => {
  const MISSED = [2, 2, 2]

  it.each([
    ['30 lb', '27.5 lb'],
    ['60 lb', '55 lb'],
    ['12 kg', '11 kg'],
    ['30 kg', '27.5 kg'],
    ['2 × 12 kg each', '2 × 11 kg each'],
  ])('takes one step off %s', (logged, expected) => {
    expectDose(item(sets({ weight: logged })), reps(MISSED, logged), sets({ weight: expected }))
  })

  it('steps down from the PLANNED weight when that or less was lifted, or nothing readable', () => {
    const planned = item(sets({ weight: '30 lb' }))
    const easier = sets({ weight: '27.5 lb' })
    // 13.5 kg is 29.8 lb.
    for (const logged of ['30 lb', '20 lb', '30', '20', '13.5 kg', 'the usual', 'bodyweight']) {
      expectDose(planned, reps(MISSED, logged), easier)
    }
    expectDose(planned, reps(MISSED), easier)
  })

  it.each(['30.5 lb', '45 lb', '45', '14 kg'])(
    'repeats when %s was lifted, more than the 30 lb planned',
    (logged) => {
      const planned = item(sets({ weight: '30 lb' }))
      expectRepeat(planned, reps(MISSED, logged))
      expectRepeat(planned, reps(MISSED, logged, 'partial'))
    },
  )

  it.each(['red band', '9 lb', '3 kg'])('repeats %s: unreadable, or too big a step', (weight) => {
    expectRepeat(item(sets({ weight })), reps(MISSED, weight))
  })

  it('repeats a weight logged where none was planned: there is no plan to step from', () => {
    for (const planned of [
      item(sets(), { name: 'Push-up' }),
      item(sets({ weight: 'bodyweight' })),
    ]) {
      expectRepeat(planned, reps(MISSED, '20 lb'))
      expectRepeat(planned, reps(MISSED, 'red band', 'partial'))
    }
    // The control: with nothing logged the bodyweight ladder answers.
    expect(next(item(sets(), { name: 'Push-up' }), reps(MISSED)).variant).toBe('Knee push-up')
  })

  it('takes the step off a hold, a duration and an interval count', () => {
    expectDose(item(hold(30)), held([10, 10]), hold(27))
    expectDose(item(duration(20)), ran(5), duration(18))
    expectDose(item(duration(2)), ran(1), duration(1.75))
    expectDose(item(intervals(5)), rounds(2), intervals(4))
    expectDose(item(intervals(5)), rounds(2, 'partial'), intervals(4))
  })

  it('repeats a step over a quarter of the value, and never goes under one round', () => {
    expectRepeat(item(hold(3)), held([0, 0]))
    expectRepeat(item(duration(0.75)), ran(0.25))
    expectRepeat(item(intervals(1)), rounds(0))
  })

  it.each(['10 lb', '4 kg'])('repeats %s: the step down could never be taken back up', (weight) => {
    expectRepeat(item(sets({ weight })), reps(MISSED, weight))
  })

  it('repeats a hold and a duration whose step down could never be taken back up', () => {
    expectRepeat(item(hold(4)), held([0, 0]))
    expectRepeat(item(duration(1)), ran(0.25))
  })

  it.each([
    ['12.5 lb', '10 lb'],
    ['5 kg', '4 kg'],
  ])('goes from %s down to %s and back up', (from, to) => {
    const down = next(item(sets({ weight: from })), reps(MISSED, from))
    expect(down.dose).toEqual(sets({ weight: to }))
    expectDose(down, reps([10, 10, 10], to), sets({ weight: from }))
  })

  it('goes down and back up with the shortest hold and duration that step', () => {
    expectDose(item(hold(5)), held([0, 0]), hold(4))
    expectDose(item(hold(4)), held([4, 4]), hold(5))
    expectDose(item(duration(1.25)), ran(0.25), duration(1))
    expectDose(item(duration(1)), ran(1), duration(1.25))
  })

  it('has no weekly cap on the way down', () => {
    const plank = item(hold(30))
    const press = item(sets({ weight: '30 lb' }))
    expectDose(plank, held([10, 10]), hold(27), weekWith(plank, hold(20)))
    expectDose(
      press,
      reps(MISSED, '30 lb'),
      sets({ weight: '27.5 lb' }),
      weekWith(press, sets({ weight: '20 lb' })),
    )
  })
})

describe('STEPPED_DOSE_FIELDS', () => {
  const STEPS = {
    sets: { dose: sets({ weight: '100 lb' }), met: reps([10, 10, 10], '100 lb') },
    hold: { dose: hold(30), met: held([30, 30]) },
    duration: { dose: duration(20), met: ran(20) },
    intervals: { dose: intervals(6), met: rounds(6) },
  }

  it.each(Object.entries(STEPPED_DOSE_FIELDS))(
    'a step of %s changes its %s alone',
    (kind, field) => {
      const { dose, met } = STEPS[kind as keyof typeof STEPS]
      const subject = item(dose)

      const stepped = next(subject, met)

      expect(stepped).not.toEqual(subject)
      const planned = dose[field as keyof Dose]
      expect(stepped.dose[field as keyof Dose]).not.toEqual(planned)
      expect({ ...stepped, dose: { ...stepped.dose, [field]: planned } }).toEqual(subject)
    },
  )

  it('names every kind of dose but a circuit, which never steps', () => {
    const kinds = doseSchema.options.map((option) => option.shape.kind.value)
    expect([...Object.keys(STEPPED_DOSE_FIELDS), 'circuit'].sort()).toEqual([...kinds].sort())
  })
})

describe('progressRoute', () => {
  const route: SessionRoute = {
    id: 'main',
    name: 'Main',
    items: [
      { id: 'a', name: 'Plank', dose: hold(30), cues: [] },
      { id: 'b', name: 'Jog', dose: duration(20), cues: [] },
      { id: 'c', name: 'Sprints', dose: intervals(6), cues: [] },
    ],
  }

  it("moves each item by its own result and its own week, keeping the route's order", () => {
    const out = progressRoute(
      route,
      [
        { itemId: 'c', status: 'done', actual: { kind: 'intervals', rounds: 6 } },
        { itemId: 'a', status: 'done', actual: { kind: 'hold', holdSec: [30, 30] } },
      ],
      (itemId) => {
        const own = route.items.filter((each) => each.id === itemId)
        return itemId === 'c' ? [...own, { ...own[0]!, dose: intervals(5) }] : own
      },
    )

    expect(out.id).toBe('main')
    expect(out.name).toBe('Main')
    expect(out.items.map((each) => each.id)).toEqual(['a', 'b', 'c'])
    expect(out.items[0]!.dose).toStrictEqual(hold(33))
    expect(out.items[1]).toBe(route.items[1])
    expect(out.items[2]).toBe(route.items[2])
  })

  it('does not change its input', () => {
    const before = structuredClone(route)
    progressRoute(
      route,
      [{ itemId: 'a', status: 'done', actual: { kind: 'hold', holdSec: [30, 30] } }],
      (itemId) => route.items.filter((each) => each.id === itemId),
    )
    expect(route).toStrictEqual(before)
  })
})

describe('progressRoute: the event length is a ceiling', () => {
  type Entry = readonly [Dose, CheckInActual?, Partial<SessionItem>?]

  /** The doses after one check-in on a route of these items, in an event of `minutes`. */
  function after(minutes: number | undefined, ...entries: readonly Entry[]): Dose[] {
    return routeAfter(minutes, ...entries).items.map(({ dose }) => dose)
  }

  function routeAfter(minutes: number | undefined, ...entries: readonly Entry[]): SessionRoute {
    const items = entries.map(([dose, , extra], at) => item(dose, { id: `i${at}`, ...extra }))
    const results = entries.flatMap(([, actual], at): CheckInResult[] =>
      actual === undefined ? [] : [{ itemId: `i${at}`, status: 'done', actual }],
    )
    const route = { id: 'main', name: 'Main', items } as SessionRoute
    return progressRoute(
      route,
      results,
      (itemId) => items.filter(({ id }) => id === itemId),
      minutes,
    )
  }

  const RUN_20: Entry = [duration(20), { kind: 'duration', minutes: 20 }]
  const heldFor = (count: number, holdSec: number): CheckInActual => ({
    kind: 'hold',
    holdSec: Array.from({ length: count }, () => holdSec),
  })

  it('takes a step that exactly fills the event, not one a minute over it', () => {
    const run: Entry = [duration(28), { kind: 'duration', minutes: 28 }]
    expect(after(30, run)).toEqual([duration(30)])
    expect(after(29, run)).toEqual([duration(28)])
  })

  it('has no ceiling when no length is given', () => {
    expect(after(undefined, RUN_20)).toEqual([duration(22)])
  })

  it('doubles the minutes of a per-side duration', () => {
    const ride: Dose = { kind: 'duration', minutes: 20, perSide: true }
    const done: CheckInActual = { kind: 'duration', minutes: 20 }
    expect(after(44, [ride, done])).toEqual([{ ...ride, minutes: 22 }])
    expect(after(43, [ride, done])).toEqual([ride])
  })

  it('counts the work and the rest of every round', () => {
    const done: CheckInActual = { kind: 'intervals', rounds: 8 }
    expect(after(9, [intervals(8), done])).toEqual([intervals(9)])
    expect(after(8, [intervals(8), done])).toEqual([intervals(8)])
    // Per side: 2 x 40 s of work and 40 s of rest, 2 minutes a round.
    const sided: Dose = {
      kind: 'intervals',
      rounds: 8,
      workSec: 40,
      restSec: 40,
      perSide: true,
    }
    expect(after(18, [sided, done])).toEqual([{ ...sided, rounds: 9 }])
    expect(after(17, [sided, done])).toEqual([sided])
  })

  it.each([
    // 20 x (33 + 27) s.
    ['with its rest', { restSec: 27 }, 20, 20],
    // 20 x 33 s.
    ['with no rest', {}, 20, 11],
    // 20 x (2 x 33 + 54) s: the rest is not doubled.
    ['per side', { restSec: 54, perSide: true }, 40, 40],
  ])('counts every hold %s', (_name, extra, values, minutes) => {
    const dose: Dose = { kind: 'hold', holds: 20, holdSec: 30, ...extra }
    const entry: Entry = [dose, heldFor(values, 30)]
    expect(after(minutes, entry)).toEqual([{ ...dose, holdSec: 33 }])
    expect(after(minutes - 1, entry)).toEqual([dose])
  })

  it.each([
    // 4 x (10 reps x 3 s + 60 s).
    ['sets at the most reps', sets({ sets: 4 }), 6],
    // 4 x (2 x 30 s + 60 s): the rest is not doubled.
    ['per-side sets', sets({ sets: 4, perSide: true }), 8],
    [
      // 3 x (30 s hold + 30 s of reps + 60 s of rest).
      'a circuit',
      {
        kind: 'circuit',
        rounds: 3,
        restSec: 60,
        parts: [
          { id: 'a', name: 'Hold', dose: { kind: 'hold', holds: 1, holdSec: 30 } },
          {
            id: 'b',
            name: 'Reps',
            dose: { kind: 'sets', sets: 1, repsMin: 8, repsMax: 10, restSec: 0 },
          },
        ],
      } satisfies Dose,
      6,
    ],
    [
      // 2 x 60 s.
      'a circuit with no rest',
      {
        kind: 'circuit',
        rounds: 2,
        parts: [{ id: 'a', name: 'Row', dose: { kind: 'duration', minutes: 1 } }],
      } satisfies Dose,
      2,
    ],
  ])('counts the rest of the route: %s', (_name, dose, minutes) => {
    expect(after(22 + minutes, [dose], RUN_20)).toEqual([dose, duration(22)])
    expect(after(21 + minutes, [dose], RUN_20)).toEqual([dose, duration(20)])
  })

  it('counts the steps already taken, in the order of the route', () => {
    const jog: Entry = [duration(10), { kind: 'duration', minutes: 10 }]
    expect(after(33, RUN_20, jog)).toEqual([duration(22), duration(11)])
    expect(after(32, RUN_20, jog)).toEqual([duration(22), duration(10)])
    // The run's 2 minutes do not fit, the jog's 1 does.
    expect(after(31, RUN_20, jog)).toEqual([duration(20), duration(11)])
  })

  it('gives the room of an easier step to the items after it, not before it', () => {
    const missed: Entry = [duration(20), { kind: 'duration', minutes: 5 }]
    expect(after(40, missed, RUN_20)).toEqual([duration(18), duration(22)])
    expect(after(40, RUN_20, missed)).toEqual([duration(20), duration(18)])
  })

  it('never stops an easier step, in a route already over the length', () => {
    expect(after(10, [duration(20), { kind: 'duration', minutes: 5 }])).toEqual([duration(18)])
    expect(after(10, RUN_20)).toEqual([duration(20)])
  })

  it('never stops a step that adds no time: a weight, or the next move', () => {
    const topped: CheckInActual = { kind: 'sets', reps: [10, 10, 10] }
    expect(after(1, [sets({ weight: '30 lb' }), { ...topped, weight: '30 lb' }])).toEqual([
      sets({ weight: '32.5 lb' }),
    ])
    const moved = routeAfter(1, [sets(), topped, { name: 'Push-up' }])
    expect(moved.items[0]).toMatchObject({ variant: 'Close-grip push-up' })
  })
})

describe('isWithinOneStep', () => {
  function expectWithin(a: SessionItem, b: SessionItem, within: boolean): void {
    expect(isWithinOneStep(a, b)).toBe(within)
    expect(isWithinOneStep(b, a)).toBe(within)
  }

  it.each([
    ['the same seconds', hold(30), hold(30), true],
    ['a step of seconds', hold(30), hold(33), true],
    ['under a step of seconds', hold(30), hold(31), true],
    ['over a step of seconds', hold(30), hold(34), false],
    ['two steps of seconds', hold(30), hold(36), false],
    ['a step of minutes', duration(20), duration(22), true],
    ['over a step of minutes', duration(20), duration(23), false],
    ['a step of odd minutes', duration(1.95), duration(2.2), true],
    ['over a step of odd minutes', duration(1.95), duration(2.21), false],
    ['a round', intervals(5), intervals(6), true],
    ['two rounds', intervals(5), intervals(7), false],
    ['a step of weight', sets({ weight: '20 lb' }), sets({ weight: '22.5 lb' }), true],
    ['a heavy step', sets({ weight: '50 lb' }), sets({ weight: '55 lb' }), true],
    ['two steps of weight', sets({ weight: '20 lb' }), sets({ weight: '25 lb' }), false],
    ['a weight where none was planned', sets(), sets({ weight: '20 lb' }), true],
    ['a weight on bodyweight', sets({ weight: 'bodyweight' }), sets({ weight: '9 kg' }), true],
    ['a band where nothing was planned', sets(), sets({ weight: 'red' }), false],
    ['one weight against two', sets({ weight: '20 lb' }), sets({ weight: '2 × 20 lb' }), false],
    ['another unit', sets({ weight: '20 lb' }), sets({ weight: '20 kg' }), false],
    ['one weight written twice', sets({ weight: 'red' }), sets({ weight: 'red' }), true],
    ['weights nobody can read', sets({ weight: 'red' }), sets({ weight: 'blue' }), false],
    ['another kind of dose', hold(30), duration(30), false],
    ['another number of sets', sets(), sets({ sets: 4 }), false],
    ['another rest beside a step', hold(30), { ...hold(33), restSec: 60 } as Dose, false],
    ['a side each beside a step', hold(30), hold(33, { perSide: true }), false],
  ])('%s', (_name, a, b, within) => {
    expectWithin(item(a), item(b), within)
  })

  it('sees past the cues and the picture, not past the name', () => {
    const planned = item(hold(30))
    expectWithin(planned, item(hold(33), { cues: ['Another cue'], diagram: PUSH_UP_DIAGRAM }), true)
    expectWithin(planned, item(hold(33), { name: 'Another move' }), false)
  })

  it('takes one rung of a ladder, not two, nor a rung and another dose', () => {
    const push = item(sets(), { name: 'Push-up' })
    expectWithin(push, { ...push, variant: 'Close-grip push-up' }, true)
    expectWithin(push, { ...push, variant: 'Knee push-up' }, true)
    expectWithin(push, { ...push, variant: 'Decline push-up' }, false)
    expectWithin(push, { ...push, variant: 'Archer press' }, false)
    expectWithin(
      push,
      { ...push, variant: 'Close-grip push-up', dose: sets({ repsMax: 12 }) },
      false,
    )
  })
})

describe('the engine module', () => {
  it('is client-safe: no database, auth or server import', () => {
    const source = readFileSync(join(__dirname, 'session-progression.ts'), 'utf8')
    expect(source).not.toMatch(/from ['"](?:@\/(?:db|auth|server)|drizzle-orm|server-only)/)
  })
})

describe('pounds planned, kilograms logged', () => {
  const planned = item(sets({ weight: '45 lb' }))

  it('was lifted when the kilograms weigh as much, and steps in the planned pounds', () => {
    // 20.5 kg is 45.2 lb, 20 kg is 44.1 lb.
    expectDose(planned, reps([10, 10, 10], '20.5 kg'), sets({ weight: '47.5 lb' }))
    expectRepeat(planned, reps([10, 10, 10], '20 kg'))
  })
})

describe('per-side doses that record one value', () => {
  const ride = item({ kind: 'duration', minutes: 20, effort: 'easy', perSide: true })
  const bouts = item({ kind: 'intervals', rounds: 8, workSec: 30, restSec: 30, perSide: true })

  it('does not ask for the value twice', () => {
    expect(next(ride, ran(20)).dose).toMatchObject({ minutes: 22, perSide: true })
    expect(next(bouts, rounds(8)).dose).toMatchObject({ rounds: 9, perSide: true })
  })

  it('repeats from three quarters and goes down under it', () => {
    expectRepeat(ride, ran(15, 'partial'))
    expectRepeat(bouts, rounds(6, 'partial'))
    expect(next(ride, ran(14, 'partial')).dose).toMatchObject({ minutes: 18 })
    expect(next(bouts, rounds(5, 'partial')).dose).toMatchObject({ rounds: 7 })
  })
})

describe('isRecorded', () => {
  it('is false for a skipped and for a missing result', () => {
    expect(isRecorded(held([30, 30], 'partial'))).toBe(true)
    expect(isRecorded({ itemId: 'it', status: 'skipped' })).toBe(false)
    expect(isRecorded(undefined)).toBe(false)
  })
})

describe('hasAmounts', () => {
  it.each<[string, CheckInResult | undefined, boolean]>([
    ['amounts of its own kind', held([5], 'partial'), true],
    ['amounts of another kind', ran(5), false],
    ['no amounts', { itemId: 'it', status: 'done' }, false],
    ['a skip', held([5], 'skipped'), false],
    ['no result', undefined, false],
  ])('reads %s', (_name, given, expected) => {
    expect(hasAmounts(item(hold(30)), given)).toBe(expected)
  })
})

describe('weightWithAmount', () => {
  it.each<[string | undefined, number, string | null]>([
    ['25 lb', 20, '20 lb'],
    ['2 × 12 kg each', 10, '2 × 10 kg each'],
    ['12.5 kg', 12.5, '12.5 kg'],
    ['25 lb', 30, '30 lb'],
    ['25 lb', 0.0001, null],
    ['red band', 5, null],
    ['bodyweight', 5, null],
    [undefined, 5, null],
  ])('takes %s to %d', (planned, amount, expected) => {
    expect(weightWithAmount(planned, amount)).toBe(expected)
  })
})

describe('isNoHarder', () => {
  const squats = item(sets({ weight: '20 kg' }))

  it.each<[string, Dose, Dose, boolean]>([
    ['the same sets', sets({}), sets({}), true],
    ['fewer sets', sets({ sets: 3 }), sets({ sets: 2 }), true],
    ['more sets', sets({ sets: 3 }), sets({ sets: 4 }), false],
    ['more reps at the top', sets({ repsMax: 10 }), sets({ repsMax: 11 }), false],
    ['more reps at the bottom', sets({ repsMin: 8 }), sets({ repsMin: 9 }), false],
    [
      'more sets of fewer reps',
      sets({ sets: 3 }),
      sets({ sets: 4, repsMin: 1, repsMax: 1 }),
      false,
    ],
    ['less weight', sets({ weight: '20 kg' }), sets({ weight: '15 kg' }), true],
    ['no weight', sets({ weight: '20 kg' }), sets({}), true],
    ['more weight', sets({ weight: '20 kg' }), sets({ weight: '20.5 kg' }), false],
    ['more weight in the other unit', sets({ weight: '20 kg' }), sets({ weight: '45 lb' }), false],
    ['a weight nobody planned', sets({}), sets({ weight: '1 kg' }), false],
    [
      'a weight that cannot be read',
      sets({ weight: 'red band' }),
      sets({ weight: 'blue band' }),
      false,
    ],
    ['the same unread weight', sets({ weight: 'red band' }), sets({ weight: 'red band' }), true],
    ['less rest', sets({ restSec: 60 }), sets({ restSec: 30 }), false],
    ['a shorter hold', hold(30), hold(20), true],
    ['a longer hold', hold(30), hold(31), false],
    ['another kind', hold(30), { kind: 'duration', minutes: 0.5 }, false],
    ['fewer minutes', { kind: 'duration', minutes: 20 }, { kind: 'duration', minutes: 15 }, true],
    ['more minutes', { kind: 'duration', minutes: 20 }, { kind: 'duration', minutes: 20.5 }, false],
    [
      'longer work in fewer rounds',
      { kind: 'intervals', rounds: 8, workSec: 30, restSec: 30 },
      { kind: 'intervals', rounds: 2, workSec: 40, restSec: 30 },
      false,
    ],
    [
      'one side made two',
      { kind: 'duration', minutes: 20 },
      { kind: 'duration', minutes: 20, perSide: true },
      false,
    ],
    [
      'another pace',
      { kind: 'duration', minutes: 20, effort: 'easy' },
      { kind: 'duration', minutes: 20, effort: 'all out' },
      false,
    ],
    [
      'fewer rounds of a circuit',
      { kind: 'circuit', rounds: 3, parts: [{ id: 'p', name: 'Row', dose: hold(5) as never }] },
      { kind: 'circuit', rounds: 2, parts: [{ id: 'p', name: 'Row', dose: hold(5) as never }] },
      true,
    ],
    [
      'another part in a circuit',
      { kind: 'circuit', rounds: 3, parts: [{ id: 'p', name: 'Row', dose: hold(5) as never }] },
      { kind: 'circuit', rounds: 3, parts: [{ id: 'p', name: 'Row', dose: hold(4) as never }] },
      false,
    ],
  ])('reads %s', (_name, planned, proposed, expected) => {
    expect(isNoHarder(item(planned), item(proposed))).toBe(expected)
  })

  it('refuses a move further up the same ladder, by the variant when there is one', () => {
    const knee = { ...squats, name: 'Push-up', variant: 'Knee push-up' }
    expect(isNoHarder(knee, { ...squats, name: 'Push-up' })).toBe(false)
    expect(isNoHarder(knee, { ...squats, name: 'Incline push-up' })).toBe(true)
    // On no ladder the app has no order for them, so only the numbers count.
    expect(isNoHarder(knee, { ...squats, name: 'Bear crawl' })).toBe(true)
  })
})
