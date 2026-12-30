import { describe, expect, it } from 'vitest'
import type { ItemTouches, RouteTouches } from '@/lib/check-in-touches'
import type { SessionItem, SessionRoute } from '@/lib/schemas/session-plan'
import { afterPlanEdit } from './plan-edit-drafts'

const SQUAT: SessionItem = {
  id: 'squat',
  name: 'Squat',
  dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 5, restSec: 60 },
  cues: [],
}
const WALK: SessionItem = {
  id: 'walk',
  name: 'Walk',
  dose: { kind: 'duration', minutes: 5 },
  cues: [],
}
const DRAFT: ItemTouches = {
  status: { value: 'done', fresh: false },
  note: { value: 'Left knee sore', fresh: false },
}

function routeOf(...items: SessionItem[]): SessionRoute {
  return { id: 'main', name: 'Main', items: items as SessionRoute['items'] }
}

describe('afterPlanEdit', () => {
  const before = routeOf(SQUAT, WALK)

  it('keeps everything through a reorder', () => {
    const edits = { squat: DRAFT, walk: DRAFT }
    expect(afterPlanEdit(before, routeOf(WALK, SQUAT), edits)).toEqual(edits)
  })

  it.each([
    ['a new name', { ...SQUAT, name: 'Back squat' }],
    ['a new cue', { ...SQUAT, cues: ['Chest up'] }],
    ['a new variant', { ...SQUAT, variant: 'With a pause' }],
  ])('keeps everything through %s', (_label, squat) => {
    const edits = { squat: DRAFT, walk: DRAFT }
    expect(afterPlanEdit(before, routeOf(squat, WALK), edits)).toEqual(edits)
  })

  it('takes a dose whose keys are in another order as the same dose', () => {
    const dose = { kind: 'duration', minutes: 5 } as const
    const part = { id: 'press', name: 'Press', dose, cues: [] }
    const circuit: SessionItem = {
      ...SQUAT,
      dose: { kind: 'circuit', rounds: 3, parts: [part], restSec: 60 },
    }
    const rebuilt: SessionItem = {
      ...circuit,
      name: 'Finisher',
      dose: {
        kind: 'circuit',
        restSec: 60,
        parts: [{ cues: [], dose, name: 'Press', id: 'press' }],
        rounds: 3,
      },
    }
    expect(afterPlanEdit(routeOf(circuit), routeOf(rebuilt), { squat: DRAFT })).toEqual({
      squat: DRAFT,
    })
  })

  it('takes perSide off and no perSide as the same dose', () => {
    const spelledOut = { ...SQUAT, dose: { ...SQUAT.dose, perSide: false } } as SessionItem
    const edits = { squat: DRAFT, walk: DRAFT }
    expect(afterPlanEdit(routeOf(spelledOut, WALK), before, edits)).toEqual(edits)
  })

  describe('in a circuit part', () => {
    type Part = Extract<SessionItem['dose'], { kind: 'circuit' }>['parts'][number]
    const HOLD = { kind: 'hold', holds: 2, holdSec: 30 } as const
    const LINE = { kind: 'line', x1: 10, y1: 50, x2: 90, y2: 50 } as const
    const PART: Part = {
      id: 'plank',
      name: 'Plank',
      dose: HOLD,
      diagram: { alt: 'A straight line', shapes: [LINE] },
    }
    const circuitOf = (part: Part): SessionRoute =>
      routeOf({ ...SQUAT, dose: { kind: 'circuit', rounds: 3, parts: [part], restSec: 60 } })

    it.each<[string, Part]>([
      ['an empty cue list', { ...PART, cues: [] }],
      ['perSide off', { ...PART, dose: { ...HOLD, perSide: false } }],
      [
        'a diagram line with emphasis off',
        { ...PART, diagram: { alt: 'A straight line', shapes: [{ ...LINE, emphasis: false }] } },
      ],
    ])('takes %s and leaving it out as the same dose', (_label, spelledOut) => {
      const edits = { squat: DRAFT }
      expect(afterPlanEdit(circuitOf(spelledOut), circuitOf(PART), edits)).toEqual(edits)
    })

    it('takes perSide turned off as a changed dose', () => {
      const perSide = circuitOf({ ...PART, dose: { ...HOLD, perSide: true } })
      const edits: RouteTouches = afterPlanEdit(perSide, circuitOf(PART), { squat: DRAFT })
      expect(edits.squat).toMatchObject({ status: { value: null, fresh: true }, note: DRAFT.note })
    })
  })

  it('starts a changed dose from the plan with the note kept, and leaves it so in later edits', () => {
    const eased = routeOf({ ...SQUAT, dose: WALK.dose }, WALK)
    const fresh = {
      status: { value: null, fresh: true },
      weight: { value: '', fresh: true },
      value0: { value: '5', fresh: true },
    }
    const once = afterPlanEdit(before, eased, { squat: DRAFT, walk: DRAFT })
    expect(once).toEqual({ squat: { ...fresh, note: DRAFT.note }, walk: DRAFT })
    // An untouched form too: the stored check-in answered the old dose.
    expect(afterPlanEdit(before, eased, {})).toEqual({ squat: fresh, walk: {} })
    expect(afterPlanEdit(eased, eased, once)).toEqual(once)
  })

  it.each([
    ['a swap', routeOf({ ...SQUAT, id: 'lunge' }, WALK), ['walk']],
    ['a removal', routeOf(SQUAT), ['squat']],
    ['an addition', routeOf(SQUAT, WALK, { ...WALK, id: 'jog' }), ['squat', 'walk']],
  ])('keeps the changes of the exercises still in the plan after %s', (_l, after, kept) => {
    const edits: RouteTouches = afterPlanEdit(before, after, { squat: DRAFT, walk: DRAFT })
    expect(Object.keys(edits)).toEqual(expect.arrayContaining(kept))
    expect(Object.keys(edits)).toHaveLength(kept.length)
  })
})
