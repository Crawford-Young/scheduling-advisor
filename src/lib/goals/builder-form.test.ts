import { describe, expect, it } from 'vitest'
import { newTargetDraft, type ExistingMeasure, type GoalTargetDraft } from '@/lib/goals/builder'
import {
  buildGoalUpdate,
  dayAfter,
  daysMoved,
  editDateError,
  explainShiftedDue,
  goalToDrafts,
  hasCheckpointToMove,
  isTemplateDraft,
  keepsBaseline,
  mergeDrafts,
  overflowsTargets,
  shiftCheckpoints,
  stillNeeded,
  type StoredGoal,
  type StoredTarget,
} from '@/lib/goals/builder-form'
import { composeGoal } from '@/lib/goals/compose'
import { KG_PER_LB, type UnitPrefs } from '@/lib/units'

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

// The edit form (cybond-specs#39 slice 3): a stored goal back to the builder's
// drafts, and the drafts to `saveGoalChanges` input.

const IMPERIAL: UnitPrefs = { massUnit: 'lb', distanceUnit: 'mi' }
const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const WEIGHT_ID = '22222222-2222-4222-8222-222222222222'
const RUNS_ID = '33333333-3333-4333-8333-333333333333'
const SLEEP_ID = '44444444-4444-4444-8444-444444444444'
const MEASURES: readonly ExistingMeasure[] = [
  { id: WEIGHT_ID, name: 'Body weight', dimension: 'mass', freeUnit: null },
  { id: RUNS_ID, name: 'Runs', dimension: 'distance', freeUnit: null },
  { id: SLEEP_ID, name: 'Sleep', dimension: 'duration', freeUnit: null },
]
const targetId = (n: number): string => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`

function stored(fields: Partial<StoredTarget> = {}): StoredTarget {
  return {
    id: targetId(1),
    measureId: WEIGHT_ID,
    label: 'Body weight',
    kind: 'reach',
    window: 'entry',
    aggregation: 'latest',
    comparator: 'lte',
    value: 75,
    valueHi: null,
    baseline: null,
    startsOn: null,
    dueOn: null,
    ...fields,
  }
}

function goal(targets: readonly StoredTarget[], fields: Partial<StoredGoal> = {}): StoredGoal {
  return {
    id: GOAL_ID,
    title: 'Marathon',
    kind: 'milestone',
    startedOn: '2027-01-10',
    targetDate: '2027-10-10',
    targets,
    ...fields,
  }
}

const noId = (): string => {
  throw new Error('no new measure expected')
}

describe('goalToDrafts', () => {
  it('writes canonical values back in the owner’s units', () => {
    const drafts = goalToDrafts(
      goal([
        stored({ value: 170 * KG_PER_LB }),
        stored({
          id: targetId(2),
          label: 'Lose 11 lb',
          kind: 'change',
          comparator: null,
          value: -5,
          baseline: 82,
          dueOn: '2027-06-01',
        }),
        stored({
          id: targetId(3),
          measureId: SLEEP_ID,
          label: 'Sleep',
          kind: 'range',
          window: 'day',
          aggregation: 'sum',
          comparator: null,
          value: 420,
          valueHi: 540,
        }),
      ]),
      MEASURES,
      IMPERIAL,
    )
    expect(drafts[0]).toEqual({
      ...newTargetDraft(targetId(1), WEIGHT_ID),
      comparator: 'lte',
      value: '170',
    })
    expect(drafts[1]).toMatchObject({
      key: targetId(2),
      label: 'Lose 11 lb',
      kind: 'change',
      direction: 'down',
      value: '11',
      baseline: '180.8',
      dueOn: '2027-06-01',
    })
    expect(drafts[2]).toMatchObject({
      measure: SLEEP_ID,
      kind: 'range',
      window: 'day',
      aggregation: 'sum',
      value: '420',
      valueHi: '540',
    })
  })

  it('reads a gain as an increase, and leaves a count unconverted', () => {
    const [gain, count] = goalToDrafts(
      goal([
        stored({ kind: 'change', comparator: null, value: 2, baseline: 60 }),
        stored({
          id: targetId(2),
          kind: 'above',
          comparator: null,
          aggregation: 'count',
          value: 3,
        }),
      ]),
      MEASURES,
      IMPERIAL,
    )
    expect(gain).toMatchObject({ direction: 'up', value: '4.4' })
    expect(count).toMatchObject({ aggregation: 'count', value: '3' })
  })

  it('shows a measure it cannot find as its plain number', () => {
    const [draft] = goalToDrafts(goal([stored({ measureId: GOAL_ID, value: 12.5 })]), [], IMPERIAL)
    expect(draft).toMatchObject({ measure: GOAL_ID, label: 'Body weight', value: '12.5' })
  })
})

describe('shiftCheckpoints', () => {
  const run = (n: number, fields: Partial<StoredTarget>): StoredTarget =>
    stored({ id: targetId(n), measureId: RUNS_ID, comparator: 'gte', ...fields })
  const before = goal([
    run(1, { kind: 'checkpoint', dueOn: '2027-01-31' }),
    run(2, { kind: 'reach', dueOn: '2027-03-01' }),
    run(3, { kind: 'checkpoint', dueOn: '2027-06-01' }),
  ])
  const drafts = goalToDrafts(before, MEASURES, PREFS)
  const LATER = daysMoved('2027-04-11', '2027-04-25')
  const dues = (shifted: readonly GoalTargetDraft[]): string[] => shifted.map((d) => d.dueOn)

  it('moves each stored checkpoint by the days the target date moved, either way', () => {
    expect(dues(shiftCheckpoints(before, drafts, LATER))).toEqual([
      '2027-02-14',
      '2027-03-01',
      '2027-06-15',
    ])
    const earlier = shiftCheckpoints(before, drafts, daysMoved('2027-04-11', '2027-03-11'))
    expect(dues(earlier)).toEqual(['2026-12-31', '2027-03-01', '2027-05-01'])
  })

  it('leaves a checkpoint added in this edit where the person put it', () => {
    const added: GoalTargetDraft = {
      ...newTargetDraft('t1', RUNS_ID),
      kind: 'checkpoint',
      dueOn: '2027-05-05',
    }
    const blank: GoalTargetDraft = { ...added, key: 't2', dueOn: '' }
    expect(dues(shiftCheckpoints(before, [...drafts, added, blank], LATER)).slice(2)).toEqual([
      '2027-06-15',
      '2027-05-05',
      '',
    ])
  })

  it('leaves a checkpoint re-dated in this edit where the person put it', () => {
    const [first, ...rest] = drafts
    const redated = [{ ...first!, dueOn: '2027-02-20' }, ...rest]
    expect(dues(shiftCheckpoints(before, redated, LATER))).toEqual([
      '2027-02-20',
      '2027-03-01',
      '2027-06-15',
    ])
  })

  it('leaves a checkpoint moved to another measure: that is a delete and an add', () => {
    const [first, ...rest] = drafts
    const remade = [{ ...first!, measure: WEIGHT_ID }, ...rest]
    expect(dues(shiftCheckpoints(before, remade, LATER))[0]).toBe('2027-01-31')
  })

  it('leaves a stored dated reach made a checkpoint here: it was never a checkpoint (#279)', () => {
    const [first, reach, third] = drafts as [GoalTargetDraft, GoalTargetDraft, GoalTargetDraft]
    const switched: GoalTargetDraft = { ...reach, kind: 'checkpoint' }
    expect(dues(shiftCheckpoints(before, [first, switched, third], LATER))).toEqual([
      '2027-02-14',
      '2027-03-01',
      '2027-06-15',
    ])
    expect(hasCheckpointToMove(before, [switched])).toBe(false)
  })

  it('has a checkpoint to move only while a stored one is still on its stored date', () => {
    expect(hasCheckpointToMove(before, drafts)).toBe(true)
    const [first, reach, third] = drafts as [GoalTargetDraft, GoalTargetDraft, GoalTargetDraft]
    // One re-dated, the other still as stored.
    expect(hasCheckpointToMove(before, [{ ...first, dueOn: '2027-02-20' }, reach, third])).toBe(
      true,
    )
    // Both re-dated or remade, and only a checkpoint added here beside them.
    const added: GoalTargetDraft = {
      ...newTargetDraft('t1', RUNS_ID),
      kind: 'checkpoint',
      dueOn: '2027-05-05',
    }
    const touched = [
      { ...first, dueOn: '2027-02-20' },
      reach,
      { ...third, measure: WEIGHT_ID },
      added,
    ]
    expect(hasCheckpointToMove(before, touched)).toBe(false)
    // A dated reach is not a checkpoint, and a goal with no targets has none.
    expect(hasCheckpointToMove(before, [reach])).toBe(false)
    expect(hasCheckpointToMove(before, [])).toBe(false)
  })

  it('refuses a shifted checkpoint that lands before the goal starts, or after its date', () => {
    const fields = { kind: 'milestone', targetDate: '2027-09-09', today: TODAY } as const
    const early = shiftCheckpoints(before, drafts, daysMoved('2027-10-10', '2027-09-09'))
    expect(dues(early)[0]).toBe('2026-12-31')
    expect(buildGoalUpdate(before, 'T', early, MEASURES, PREFS, noId, { ...fields })).toEqual({
      errors: { [`${targetId(1)}.dueOn`]: 'A checkpoint cannot be before the goal starts' },
    })
    // Unshifted, a checkpoint the new date leaves behind is refused as well.
    const sooner = { kind: 'milestone', targetDate: '2027-05-01', today: TODAY } as const
    expect(buildGoalUpdate(before, 'T', drafts, MEASURES, PREFS, noId, { ...sooner })).toEqual({
      errors: { [`${targetId(3)}.dueOn`]: 'A checkpoint cannot be after the target date' },
    })
    expect(
      buildGoalUpdate(before, 'T', drafts, MEASURES, PREFS, noId, { ...fields }),
    ).toHaveProperty('input')
  })

  it('names the date a shift moved a refused checkpoint to: its field still shows the old one', () => {
    const early = shiftCheckpoints(before, drafts, daysMoved('2027-10-10', '2027-09-09'))
    const refusal = 'A checkpoint cannot be before the goal starts'
    const errors = {
      title: 'Enter a title',
      [`${targetId(1)}.dueOn`]: refusal,
      [`${targetId(3)}.value`]: 'Enter a number',
    }
    expect(explainShiftedDue(errors, drafts, early)).toEqual({
      ...errors,
      [`${targetId(1)}.dueOn`]:
        `${refusal}: moved with the target date, it would be due Dec 31, 2026. ` +
        'Change its due date, or untick the move.',
    })
    // Unshifted, each message stays as the form wrote it.
    expect(explainShiftedDue(errors, drafts, drafts)).toEqual(errors)
  })

  it('counts the days a date moved, and none while a side has no date', () => {
    expect(daysMoved('2027-04-11', '2027-04-25')).toBe(14)
    expect(daysMoved('2027-04-11', '2027-03-11')).toBe(-31)
    // Across a clock change the count is still whole days.
    expect(daysMoved('2027-03-01', '2027-11-30')).toBe(274)
    expect(daysMoved('2027-04-11', '')).toBe(0)
    expect(daysMoved(null, '2027-04-25')).toBe(0)
  })
})

describe('keepsBaseline', () => {
  const before = goal([
    stored({ kind: 'change', comparator: null, value: -5, baseline: 82 }),
    stored({ id: targetId(2) }),
  ])
  const [change, reach] = goalToDrafts(before, MEASURES, PREFS)

  it('is true for a stored target that has a baseline and still reads its measure', () => {
    expect(keepsBaseline(before, change!)).toBe(true)
  })

  it('is false once the measure changes, with no stored baseline, or for a new target', () => {
    expect(keepsBaseline(before, { ...change!, measure: RUNS_ID })).toBe(false)
    expect(keepsBaseline(before, { ...reach!, kind: 'change' })).toBe(false)
    expect(keepsBaseline(before, newTargetDraft('t1', WEIGHT_ID))).toBe(false)
  })
})

describe('editDateError', () => {
  const ERROR = 'The target date must be after the goal starts'
  const past = goal([stored()], { startedOn: '2026-01-10', targetDate: '2026-10-10' })

  it('lets a milestone keep the date it has, even once that has passed', () => {
    expect(editDateError(past, '2026-10-10', TODAY)).toBeNull()
  })

  it('needs a changed date to be after today', () => {
    expect(editDateError(past, '2026-12-25', TODAY)).toBe(ERROR)
    expect(editDateError(past, TODAY, TODAY)).toBe(ERROR)
    expect(editDateError(past, '2027-02-18', TODAY)).toBeNull()
  })

  it('needs it after the goal’s own start when that is later than today', () => {
    const ahead = goal([stored()], { startedOn: '2027-02-18', targetDate: null })
    expect(editDateError(ahead, '2027-02-18', TODAY)).toBe(ERROR)
    expect(editDateError(ahead, '2027-02-19', TODAY)).toBeNull()
  })

  it('has nothing to say about an ongoing goal or an empty date', () => {
    expect(editDateError(past, '', TODAY)).toBeNull()
  })
})
