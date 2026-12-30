import type { Dose } from '@/pure/types'
import {
  countText,
  currentPartId,
  nextStepText,
  setCountText,
  stepLabel,
  timerSegments,
} from './steps'
import { armCircles, calfRaise, deadBug, kitchenCircuit, wallSit } from './testing'

/** What the card says at every step of a timer: count, label and part. */
function walk(dose: Dose): (string | null)[][] {
  const segments = timerSegments(dose) ?? []
  return segments.map((_, index) => [countText(dose, index), stepLabel(dose, index)])
}

function partsOf(dose: Dose): (string | null)[] {
  return (timerSegments(dose) ?? []).map((_, index) => currentPartId(dose, index))
}

describe('timerSegments', () => {
  it('leads in to a timed exercise', () => {
    expect(timerSegments(wallSit.dose)?.map(({ label, seconds }) => [label, seconds])).toEqual([
      ['Get ready', 5],
      ['Hold 1 of 2', 30],
      ['Rest', 20],
      ['Hold 2 of 2', 30],
    ])
  })

  it('gives sets no timer, with or without a rest', () => {
    expect(timerSegments(calfRaise.dose)).toBeNull()
    expect(timerSegments(deadBug.dose)).toBeNull()
  })
})

describe('what a timer says', () => {
  it('counts holds as sets and names the next one during the rest', () => {
    expect(walk(wallSit.dose)).toEqual([
      ['Set 1 of 2', 'Get ready'],
      ['Set 1 of 2', 'Hold'],
      ['Next: set 2 of 2', 'Rest'],
      ['Set 2 of 2', 'Hold'],
    ])
  })

  it('names the side when a hold has two', () => {
    expect(walk({ kind: 'hold', holds: 2, holdSec: 10, perSide: true })).toEqual([
      ['Set 1 of 2', 'Get ready'],
      ['Set 1 of 2', 'Left side'],
      ['Set 1 of 2', 'Switch sides'],
      ['Set 1 of 2', 'Right side'],
      ['Next: set 2 of 2', 'Switch sides'],
      ['Set 2 of 2', 'Left side'],
      ['Set 2 of 2', 'Switch sides'],
      ['Set 2 of 2', 'Right side'],
    ])
  })

  it('counts rounds of intervals and keeps their own words', () => {
    const dose: Dose = {
      kind: 'intervals',
      rounds: 2,
      workSec: 20,
      restSec: 10,
      workEffort: 'quick',
      restEffort: 'slow',
    }
    expect(walk(dose)).toEqual([
      ['Round 1 of 2', 'Get ready'],
      ['Round 1 of 2', 'Quick'],
      ['Next: round 2 of 2', 'Slow'],
      ['Round 2 of 2', 'Quick'],
    ])
  })

  it('counts rounds that follow each other with no rest', () => {
    expect(walk({ kind: 'intervals', rounds: 3, workSec: 20, restSec: 0 })).toEqual([
      ['Round 1 of 3', 'Get ready'],
      ['Round 1 of 3', 'Work'],
      ['Round 2 of 3', 'Work'],
      ['Round 3 of 3', 'Work'],
    ])
  })

  it('names the part of a circuit', () => {
    expect(walk(kitchenCircuit.dose)).toEqual([
      ['Round 1 of 2', 'Get ready'],
      ['Round 1 of 2', 'Counter push'],
      ['Round 1 of 2', 'Tiptoe hold'],
      ['Next: round 2 of 2', 'Rest'],
      ['Round 2 of 2', 'Counter push'],
      ['Round 2 of 2', 'Tiptoe hold'],
    ])
  })

  it('counts nothing when there is one of it', () => {
    expect(walk(armCircles.dose)).toEqual([
      [null, 'Get ready'],
      [null, 'Go'],
    ])
    expect(walk({ kind: 'hold', holds: 1, holdSec: 40 })).toEqual([
      [null, 'Get ready'],
      [null, 'Hold'],
    ])
  })
})

describe('currentPartId', () => {
  it('follows the parts, and names the coming one during a lead-in or a rest', () => {
    expect(partsOf(kitchenCircuit.dose)).toEqual([
      'counter-push',
      'counter-push',
      'tiptoe',
      'counter-push',
      'counter-push',
      'tiptoe',
    ])
  })

  it('follows a circuit done once on each side', () => {
    const dose: Dose = {
      kind: 'circuit',
      rounds: 1,
      perSide: true,
      parts: [
        { id: 'a', name: 'Reach', dose: { kind: 'hold', holds: 2, holdSec: 5 } },
        { id: 'b', name: 'Lean', dose: { kind: 'duration', minutes: 1 } },
      ],
    }
    // Get ready; left: two holds, one lean; switch; right: the same.
    expect(partsOf(dose)).toEqual(['a', 'a', 'a', 'b', 'a', 'a', 'a', 'b'])
  })

  it('follows a part with a rest and sides of its own', () => {
    const dose: Dose = {
      kind: 'circuit',
      rounds: 1,
      parts: [
        { id: 'a', name: 'Reach', dose: { kind: 'hold', holds: 2, holdSec: 5, restSec: 5 } },
        { id: 'b', name: 'Lean', dose: { kind: 'duration', minutes: 1, perSide: true } },
      ],
    }
    expect(partsOf(dose)).toEqual(['a', 'a', 'a', 'a', 'b', 'b', 'b'])
  })

  it('is null for anything but a circuit', () => {
    expect(currentPartId(wallSit.dose, 1)).toBeNull()
  })
})

describe('nextStepText', () => {
  function buttons(dose: Dose): string[] {
    return (timerSegments(dose) ?? []).map((_, index) => nextStepText(dose, index))
  }

  it('says what ends the step early', () => {
    expect(buttons(wallSit.dose)).toEqual(['Skip', 'Set done', 'Skip', 'Set done'])
    expect(buttons({ kind: 'hold', holds: 1, holdSec: 9, perSide: true })).toEqual([
      'Skip',
      'Side done',
      'Skip',
      'Done',
    ])
    expect(buttons({ kind: 'intervals', rounds: 2, workSec: 9, restSec: 9 })).toEqual([
      'Skip',
      'Round done',
      'Skip',
      'Round done',
    ])
    expect(buttons(armCircles.dose)).toEqual(['Skip', 'Done'])
    expect(buttons(kitchenCircuit.dose)).toEqual(['Skip', 'Next', 'Next', 'Skip', 'Next', 'Next'])
  })
})

describe('setCountText', () => {
  const dose = { kind: 'sets', sets: 3, repsMin: 5, repsMax: 5, restSec: 60 } as const

  it('counts the set under way, or the next one during a rest', () => {
    expect(setCountText(dose, 0, false)).toBe('Set 1 of 3')
    expect(setCountText(dose, 1, true)).toBe('Next: set 2 of 3')
    expect(setCountText({ ...dose, sets: 1 }, 0, false)).toBeNull()
  })
})
