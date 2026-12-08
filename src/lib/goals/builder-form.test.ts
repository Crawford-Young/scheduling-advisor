import { describe, expect, it } from 'vitest'
import { newTargetDraft } from '@/lib/goals/builder'
import {
  dayAfter,
  isTemplateDraft,
  mergeDrafts,
  overflowsTargets,
  stillNeeded,
} from '@/lib/goals/builder-form'
import { composeGoal } from '@/lib/goals/compose'
import type { UnitPrefs } from '@/lib/units'

const PREFS: UnitPrefs = { massUnit: 'kg', distanceUnit: 'km' }
const TODAY = '2027-02-17'
const NO_EDITS = { removed: new Set<string>(), redate: false, blankKey: 't9' }

describe('mergeDrafts', () => {
  it('puts template targets first, keeps typed values and drops an untouched blank', () => {
    const composed = composeGoal(['lose_weight'], { today: TODAY, prefs: PREFS })
    const typed = { ...composed.drafts[0]!, baseline: '80' }
    const byHand = { ...newTargetDraft('t1'), newName: 'Steps' }
    const merged = mergeDrafts([newTargetDraft('t0'), byHand, typed], composed, NO_EDITS)
    expect(merged.map((d) => d.key)).toEqual(['lose_weight.0', 't1'])
    expect(merged[0]?.baseline).toBe('80')
  })

  it('moves relative due dates only when the target date moved', () => {
    const options = { today: TODAY, prefs: PREFS, targetDate: '2027-10-10' }
    const composed = composeGoal(['marathon'], options)
    const edited = composed.drafts.map((d) => ({ ...d, dueOn: d.dueOn && '2027-07-07' }))
    const kept = mergeDrafts(edited, composed, NO_EDITS)
    expect(kept.map((d) => d.dueOn)).toEqual(['', '2027-07-07', '2027-07-07'])
    const moved = mergeDrafts(edited, composed, { ...NO_EDITS, redate: true })
    expect(moved.map((d) => d.dueOn)).toEqual(['', '2027-09-19', '2027-08-01'])
  })

  it('leaves out what the person removed and never returns an empty form', () => {
    const composed = composeGoal(['lose_weight'], { today: TODAY, prefs: PREFS })
    const merged = mergeDrafts([], composed, { ...NO_EDITS, removed: new Set(['lose_weight.0']) })
    expect(merged).toEqual([newTargetDraft('t9')])
  })
})

describe('stillNeeded', () => {
  const composed = composeGoal(['lose_weight', 'marathon'], { today: TODAY, prefs: PREFS })

  it('names the target date and an empty starting value', () => {
    expect(stillNeeded(composed, '', composed.drafts)).toEqual([
      'Target date',
      'Starting value for Weight lost',
    ])
  })

  it('drops a need once it is typed, removed, or no longer a change target', () => {
    const [loss, ...rest] = composed.drafts
    expect(stillNeeded(composed, '2027-10-10', [{ ...loss!, baseline: ' 80 ' }, ...rest])).toEqual(
      [],
    )
    expect(stillNeeded(composed, '2027-10-10', rest)).toEqual([])
    expect(stillNeeded(composed, '2027-10-10', [{ ...loss!, kind: 'reach' }])).toEqual([])
  })
})

describe('small helpers', () => {
  it('tells template drafts from hand-built ones by key', () => {
    expect(isTemplateDraft('marathon.2')).toBe(true)
    expect(isTemplateDraft('t3')).toBe(false)
  })

  it('counts a template’s targets against the cap of twelve', () => {
    expect(overflowsTargets('marathon', 9)).toBe(false)
    expect(overflowsTargets('marathon', 10)).toBe(true)
  })

  it('steps to the next day across a month end', () => {
    expect(dayAfter('2027-02-28')).toBe('2027-03-01')
  })
})
