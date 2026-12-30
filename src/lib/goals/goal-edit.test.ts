import { describe, expect, it } from 'vitest'
import {
  NONE_LEFT_ERROR,
  NOW_ONGOING_ERROR,
  TOO_MANY_ERROR,
  mergeGoalEdit,
  targetConflictError,
  targetGoneError,
  type EditedGoal,
  type PlacedTarget,
} from '@/lib/goals/goal-edit'
import { goalChangesSchema, type GoalChangesRequest } from '@/lib/schemas/goals'

// An edit names what changed on its page; the merge applies it to the goal as
// it is stored now, which may have moved on since the page opened.

const TODAY = '2027-02-17'
const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const MEASURE = '22222222-2222-4222-8222-222222222222'
const id = (n: number): string => `aaaaaaaa-aaaa-4aaa-8aaa-0000000000${String(n).padStart(2, '0')}`
const GOAL: EditedGoal = { kind: 'milestone', startedOn: '2027-01-10', targetDate: '2027-10-10' }
const ONGOING: EditedGoal = { ...GOAL, kind: 'ongoing', targetDate: null }

function stored(n: number, fields: Partial<PlacedTarget> = {}): PlacedTarget {
  return {
    id: id(n),
    position: n,
    measureId: MEASURE,
    label: `Target ${n}`,
    kind: 'reach',
    window: 'entry',
    aggregation: 'latest',
    comparator: 'lte',
    value: 75,
    valueHi: null,
    baseline: 90,
    startsOn: null,
    dueOn: null,
    ...fields,
  }
}
const SHOWN = { label: 'Main', kind: 'reach', aggregation: 'latest' } as const
const ADDED = {
  id: id(50),
  measureId: MEASURE,
  label: 'Stretch',
  kind: 'reach',
  window: 'entry',
  aggregation: 'latest',
  comparator: 'lte',
  value: 70,
} as const

type Changes = Omit<GoalChangesRequest, 'id'>
function merge(
  changes: Changes,
  targets: readonly PlacedTarget[] = [stored(1), stored(2)],
  goal: EditedGoal = GOAL,
): ReturnType<typeof mergeGoalEdit> {
  return mergeGoalEdit(goal, targets, goalChangesSchema.parse({ id: GOAL_ID, ...changes }), TODAY)
}
const edit = (fields: object, shown: object = SHOWN): Changes =>
  ({ edited: [{ id: id(1), shown, ...fields }] }) as Changes
const setOf = (result: ReturnType<typeof mergeGoalEdit>): unknown =>
  'error' in result ? result : result.edited[0]?.set

describe('mergeGoalEdit', () => {
  it('leaves everything the edit does not name alone', () => {
    expect(merge({ title: 'Spring' })).toEqual({
      goal: { title: 'Spring' },
      edited: [],
      added: [],
      removed: [],
    })
  })

  it('writes only the fields named of a target, and removes only the targets named', () => {
    const result = merge({ ...edit({ value: 72 }), removed: [id(2)] }, [
      stored(1),
      stored(2),
      stored(3),
    ])
    expect(result).toEqual({
      goal: {},
      edited: [{ id: id(1), set: { value: 72 } }],
      added: [],
      removed: [id(2)],
    })
  })

  it('starts an added target today, and gives one on another measure the old one’s place', () => {
    const remade = { ...ADDED, id: id(51), replaces: id(2) }
    const result = merge({ added: [ADDED, remade] })
    expect(result).toMatchObject({
      added: [
        { id: id(50), startsOn: TODAY, position: 3 },
        { id: id(51), startsOn: TODAY, position: 2 },
      ],
      removed: [id(2)],
    })
    expect(result).not.toHaveProperty('added.1.replaces')
  })

  it('puts added targets after every stored and given place, in the order sent', () => {
    // Places 0, 1 and 4 are stored; the last is replaced and the first one goes.
    const targets = [0, 1, 4].map((position, n) => stored(n, { position }))
    const [one, two, three] = [50, 51, 52].map((n) => ({ ...ADDED, id: id(n) }))
    const added = [one!, { ...two!, replaces: id(2) }, three!]
    const result = merge({ added, removed: [id(0)] }, targets)
    expect('added' in result && result.added.map((t) => t.position)).toEqual([5, 4, 6])
    // The last place counts even when its own target goes.
    expect(merge({ added: [ADDED], removed: [id(2)] }, targets)).toMatchObject({
      added: [{ position: 5 }],
    })
  })

  it('refuses another measure for a target that is gone, unless this save already moved it', () => {
    const moved = { ...ADDED, replaces: id(1) }
    expect(merge({ added: [moved] }, [stored(2)])).toEqual({ error: targetGoneError('Stretch') })
    expect(merge({ added: [moved] }, [stored(2), stored(50)])).toMatchObject({
      added: [{ id: id(50) }],
    })
  })

  it('says one thing true of a target removed and of one moved to another measure', () => {
    expect(targetGoneError('Main')).toMatch(
      /^“Main” was changed or removed since this page loaded\. Reload the page/,
    )
  })

  it('counts an added target the goal already holds once: the save was repeated', () => {
    const full = Array.from({ length: 12 }, (_, n) => stored(n + 1))
    const again = [...full.slice(1), stored(50)]
    expect(merge({ added: [ADDED] }, again)).toHaveProperty('added')
    expect(merge({ added: [ADDED] }, full)).toEqual({ error: TOO_MANY_ERROR })
  })

  it('refuses an edit that leaves no target once those removed elsewhere are gone', () => {
    expect(merge({ removed: [id(1)] }, [stored(1)])).toEqual({ error: NONE_LEFT_ERROR })
    // Removed on both pages: nothing left to do, nothing to refuse.
    expect(merge({ removed: [id(3)] })).toMatchObject({ removed: [id(3)] })
  })

  it('refuses a change to a target removed elsewhere, naming it', () => {
    expect(merge(edit({ value: 72 }), [stored(2)])).toEqual({
      error: targetGoneError('Main'),
    })
  })

  it('sets a changed date, and refuses one for a goal made ongoing elsewhere', () => {
    expect(merge({ targetDate: '2027-11-01' })).toMatchObject({
      goal: { targetDate: '2027-11-01' },
    })
    expect(merge({ targetDate: TODAY })).toEqual({
      error: 'The target date must be after the goal starts',
    })
    expect(merge({ targetDate: '2027-11-01' }, undefined, ONGOING)).toEqual({
      error: NOW_ONGOING_ERROR,
    })
    expect(
      merge({ kind: 'milestone', targetDate: '2027-11-01' }, undefined, ONGOING),
    ).toMatchObject({ goal: { kind: 'milestone', targetDate: '2027-11-01' } })
  })

  it('checks every checkpoint of the merged list against the merged dates', () => {
    const late = stored(2, { kind: 'checkpoint', comparator: 'gte', dueOn: '2027-09-01' })
    expect(merge({ targetDate: '2027-08-01' }, [stored(1), late])).toEqual({
      error: expect.stringMatching(/^A checkpoint cannot be after the target date \(“Target 2”\)/),
    })
    expect(merge({ targetDate: '2027-09-01' }, [stored(1), late])).toHaveProperty('goal')
    expect(merge({ kind: 'ongoing' }, [stored(1), late])).toEqual({
      error: expect.stringMatching(/^Only a milestone has checkpoints \(“Target 2”\)/),
    })
    const checkpoint = { ...ADDED, kind: 'checkpoint', dueOn: '2027-12-01' } as const
    expect(merge({ added: [checkpoint] })).toEqual({
      error: expect.stringMatching(/^A checkpoint cannot be after the target date \(“Stretch”\)/),
    })
  })
})

describe('mergeGoalEdit on one target', () => {
  const CONFLICT = { error: targetConflictError('Main') }

  it('clears what a new kind does not hold, whatever is stored of it now', () => {
    expect(setOf(merge(edit({ kind: 'above' })))).toEqual({
      kind: 'above',
      comparator: null,
      valueHi: null,
      baseline: null,
      dueOn: null,
    })
    // A checkpoint made a reach keeps its comparator, baseline and due date.
    const checkpoint = [stored(1, { kind: 'checkpoint', dueOn: '2027-06-01' })]
    expect(setOf(merge(edit({ kind: 'reach' }), checkpoint))).toEqual({
      kind: 'reach',
      valueHi: null,
    })
  })

  it('clears a due date, and refuses that for one made a checkpoint elsewhere', () => {
    expect(setOf(merge(edit({ dueOn: null }), [stored(1, { dueOn: '2027-06-01' })]))).toEqual({
      dueOn: null,
    })
    const checkpoint = [stored(1, { kind: 'checkpoint', dueOn: '2027-06-01' })]
    expect(merge(edit({ dueOn: null }), checkpoint)).toEqual(CONFLICT)
  })

  it('refuses a number typed for another kind of target than it is now', () => {
    const change = [stored(1, { kind: 'change', comparator: null, value: -5 })]
    expect(merge(edit({ value: 72 }), change)).toEqual(CONFLICT)
    // The kind chosen here cannot take over a number stored as a change either.
    expect(merge(edit({ kind: 'above' }), change)).toEqual(CONFLICT)
    const counted = [stored(1, { kind: 'above', window: 'week', aggregation: 'count' })]
    expect(merge(edit({ value: 72 }, { ...SHOWN, kind: 'above' }), counted)).toEqual(CONFLICT)
    // With its own number, the kind chosen here wins.
    expect(setOf(merge(edit({ kind: 'above', value: 72 }), change))).toMatchObject({
      kind: 'above',
      value: 72,
    })
  })

  it('refuses a field the kind chosen elsewhere does not hold', () => {
    const above = [stored(1, { kind: 'above', comparator: null, baseline: null })]
    expect(merge(edit({ comparator: 'gte' }), above)).toEqual(CONFLICT)
    // Making it a checkpoint here needs the comparator that went with it.
    expect(merge(edit({ kind: 'checkpoint', dueOn: '2027-06-01' }), above)).toEqual(CONFLICT)
  })

  it('reads the latest once a maintain target judges each entry', () => {
    const above = stored(1, { kind: 'above', comparator: null, baseline: null })
    const weekly = { ...above, window: 'week', aggregation: 'sum' } as const
    const shown = { ...SHOWN, kind: 'above', aggregation: 'sum' }
    expect(setOf(merge(edit({ window: 'entry' }, shown), [weekly]))).toEqual({
      window: 'entry',
      aggregation: 'latest',
    })
    expect(merge(edit({ aggregation: 'avg' }, shown), [above])).toEqual(CONFLICT)
  })

  it('refuses a low value at or above the high one stored since', () => {
    const range = { kind: 'range', comparator: null, baseline: null, valueHi: 80 } as const
    const shown = { ...SHOWN, kind: 'range' }
    expect(merge(edit({ value: 80 }, shown), [stored(1, range)])).toEqual(CONFLICT)
    expect(setOf(merge(edit({ value: 79 }, shown), [stored(1, range)]))).toEqual({ value: 79 })
  })

  it('keeps a stored starting value and captures one only where none is stored', () => {
    const change = { kind: 'change', value: -5, baseline: 88 }
    expect(setOf(merge(edit(change), [stored(1, { baseline: null })]))).toMatchObject(change)
    expect(merge(edit(change))).toEqual(CONFLICT)
    // Sent again after its answer was lost, it is what is stored.
    const saved = [stored(1, { kind: 'change', comparator: null, value: -5, baseline: 88 })]
    expect(setOf(merge(edit(change), saved))).toMatchObject(change)
  })

  it('judges a change against the stored starting value', () => {
    const change = [stored(1, { kind: 'change', comparator: null, value: -5, baseline: 3 })]
    expect(merge(edit({ value: -4 }, { ...SHOWN, kind: 'change' }), change)).toEqual({
      error: 'The target value is out of range',
    })
  })

  it('refuses a negative value unless it is a change, and a change of zero', () => {
    expect(merge(edit({ value: -4 }))).toEqual({ error: 'The value cannot be negative' })
    const change = [stored(1, { kind: 'change', comparator: null, value: -5 })]
    expect(merge(edit({ value: 0 }, { ...SHOWN, kind: 'change' }), change)).toEqual({
      error: 'A change target needs a non-zero change',
    })
  })

  it('refuses a change turned the other way once its amount is another', () => {
    const turned = { value: 5 }
    const typed = { ...SHOWN, kind: 'change', amount: 5 }
    const change = (value: number): PlacedTarget[] => [
      stored(1, { kind: 'change', comparator: null, value }),
    ]
    expect(setOf(merge(edit(turned, typed), change(-5)))).toEqual(turned)
    // Sent again after it was stored.
    expect(setOf(merge(edit(turned, typed), change(5)))).toEqual(turned)
    expect(merge(edit(turned, typed), change(-8))).toEqual(CONFLICT)
  })

  it('refuses a due date on or before the day the target starts', () => {
    const late = { error: 'The due date must be after the start date' }
    expect(merge(edit({ dueOn: '2027-02-01' }), [stored(1, { startsOn: '2027-02-01' })])).toEqual(
      late,
    )
    // Without a start of its own any day will do, the goal's first included.
    expect(setOf(merge(edit({ dueOn: '2027-01-10' })))).toEqual({ dueOn: '2027-01-10' })
    expect(merge({ added: [{ ...ADDED, dueOn: TODAY }] })).toEqual(late)
  })
})
