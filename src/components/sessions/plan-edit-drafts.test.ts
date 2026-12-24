import { describe, expect, it } from 'vitest'
import type { ItemDraft } from '@/lib/check-in-draft'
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
const DRAFT: ItemDraft = { status: 'done', values: ['5'], weight: '', note: '' }
/** What the form shows for an exercise: an answer with a note. */
const shown = (): ItemDraft => ({ ...DRAFT, note: 'Left knee sore' })

function routeOf(...items: SessionItem[]): SessionRoute {
  return { id: 'main', name: 'Main', items: items as SessionRoute['items'] }
}

describe('afterPlanEdit', () => {
  const before = routeOf(SQUAT, WALK)

  it('keeps everything through a reorder', () => {
    const edits = { squat: DRAFT, walk: DRAFT }
    expect(afterPlanEdit(before, routeOf(WALK, SQUAT), edits, shown)).toEqual({
      edits,
      keepsCheckIn: true,
    })
  })

  it.each([
    ['a new name', { ...SQUAT, name: 'Back squat' }],
    ['a new cue', { ...SQUAT, cues: ['Chest up'] }],
    ['a new variant', { ...SQUAT, variant: 'With a pause' }],
  ])('keeps everything through %s', (_label, squat) => {
    const edits = { squat: DRAFT, walk: DRAFT }
    expect(afterPlanEdit(before, routeOf(squat, WALK), edits, shown)).toEqual({
      edits,
      keepsCheckIn: true,
    })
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
    expect(afterPlanEdit(routeOf(circuit), routeOf(rebuilt), { squat: DRAFT }, shown)).toEqual({
      edits: { squat: DRAFT },
      keepsCheckIn: true,
    })
  })

  it('takes perSide off and no perSide as the same dose', () => {
    const spelledOut = { ...SQUAT, dose: { ...SQUAT.dose, perSide: false } } as SessionItem
    const edits = { squat: DRAFT, walk: DRAFT }
    expect(afterPlanEdit(routeOf(spelledOut, WALK), before, edits, shown)).toEqual({
      edits,
      keepsCheckIn: true,
    })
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
      expect(afterPlanEdit(circuitOf(spelledOut), circuitOf(PART), edits, shown)).toEqual({
        edits,
        keepsCheckIn: true,
      })
    })

    it('takes perSide turned off as a changed dose', () => {
      const perSide = circuitOf({ ...PART, dose: { ...HOLD, perSide: true } })
      const { edits, keepsCheckIn } = afterPlanEdit(
        perSide,
        circuitOf(PART),
        { squat: DRAFT },
        shown,
      )
      expect(edits.squat).toMatchObject({ status: null, note: 'Left knee sore' })
      expect(keepsCheckIn).toBe(false)
    })
  })

  it('starts a changed dose from the plan with the note kept, and leaves it so in later edits', () => {
    const eased = routeOf({ ...SQUAT, dose: WALK.dose }, WALK)
    const fresh: ItemDraft = { status: null, values: ['5'], weight: '', note: 'Left knee sore' }
    const once = afterPlanEdit(before, eased, { squat: DRAFT, walk: DRAFT }, shown)
    expect(once).toEqual({ edits: { squat: fresh, walk: DRAFT }, keepsCheckIn: false })
    // An untouched form too: the stored check-in answered the old dose.
    expect(afterPlanEdit(before, eased, {}, shown).edits).toEqual({ squat: fresh })
    expect(afterPlanEdit(eased, eased, once.edits, shown).edits).toEqual(once.edits)
  })

  it.each([
    ['a swap', routeOf({ ...SQUAT, id: 'lunge' }, WALK), ['walk']],
    ['a removal', routeOf(SQUAT), ['squat']],
    ['an addition', routeOf(SQUAT, WALK, { ...WALK, id: 'jog' }), ['squat', 'walk']],
  ])('lets go of the check-in after %s, and only of the drafts it touched', (_l, after, kept) => {
    const { edits, keepsCheckIn } = afterPlanEdit(
      before,
      after,
      { squat: DRAFT, walk: DRAFT },
      shown,
    )
    expect(Object.keys(edits)).toEqual(expect.arrayContaining(kept))
    expect(Object.keys(edits)).toHaveLength(kept.length)
    expect(keepsCheckIn).toBe(false)
  })
})
