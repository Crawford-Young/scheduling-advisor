import { describe, expect, it } from 'vitest'
import {
  STARTS_TODAY_DUE_ERROR,
  buildGoalUpdate,
  earliestDue,
  goalToDrafts,
  type StoredGoal,
  type StoredTarget,
} from '@/lib/goals/builder-form'
import { newTargetDraft, type GoalTargetDraft } from '@/lib/goals/builder'
import { goalChangesSchema } from '@/lib/schemas/goals'
import { DEFAULT_UNIT_PREFS, type UnitPrefs } from '@/lib/units'

const TODAY = '2027-02-17'
const WEIGHT = '22222222-2222-4222-8222-222222222222'
const PAGES = '33333333-3333-4333-8333-333333333333'
const [MAIN, STRETCH, NEW_ID] = [1, 2, 3].map((n) => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`) as [
  string,
  string,
  string,
  string,
]
const EXISTING = [
  { id: WEIGHT, name: 'Weight', dimension: 'mass', freeUnit: null },
  { id: PAGES, name: 'Pages', dimension: 'count', freeUnit: null },
] as const
const stored = (id: string, fields: Partial<StoredTarget> = {}): StoredTarget => ({
  id,
  measureId: WEIGHT,
  label: 'Main',
  kind: 'reach',
  window: 'entry',
  aggregation: 'latest',
  comparator: 'lte',
  value: 80,
  valueHi: null,
  baseline: 90,
  startsOn: '2027-01-20',
  dueOn: '2027-06-01',
  ...fields,
})
const GOAL: StoredGoal = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Lighter',
  kind: 'milestone',
  startedOn: '2027-01-10',
  targetDate: '2027-10-10',
  targets: [stored(MAIN), stored(STRETCH, { label: 'Stretch' })],
}

type Drafts = (drafts: GoalTargetDraft[]) => GoalTargetDraft[]
const first =
  (fields: Partial<GoalTargetDraft>): Drafts =>
  ([main, ...rest]) => [{ ...(main as GoalTargetDraft), ...fields }, ...rest]
function build(
  change: Drafts = (d) => d,
  goal: StoredGoal = GOAL,
  fields: object = {},
  prefs: UnitPrefs = DEFAULT_UNIT_PREFS,
): ReturnType<typeof buildGoalUpdate> {
  return buildGoalUpdate(
    goal,
    'title' in fields ? String(fields.title) : goal.title,
    change(goalToDrafts(goal, EXISTING, prefs)),
    EXISTING,
    prefs,
    () => NEW_ID,
    {
      kind: goal.kind,
      targetDate: goal.targetDate ?? '',
      today: TODAY,
      ...fields,
    },
  )
}
function changes(...args: Parameters<typeof build>): unknown {
  const built = build(...args)
  if ('errors' in built) return built
  expect(goalChangesSchema.safeParse(built.input).error).toBeUndefined()
  return built.input
}
const NONE = { id: GOAL.id, measures: [], edited: [], added: [], removed: [] }
const shown = { label: 'Main', kind: 'reach', aggregation: 'latest' }

describe('buildGoalUpdate', () => {
  it('sends nothing for a form nobody touched, whatever its units round', () => {
    expect(changes()).toEqual(NONE)
  })

  it('sends the title, date and kind only when each changed', () => {
    expect(changes(undefined, GOAL, { title: ' Spring ' })).toEqual({ ...NONE, title: 'Spring' })
    expect(changes(undefined, GOAL, { targetDate: '2027-11-01' })).toEqual({
      ...NONE,
      targetDate: '2027-11-01',
    })
    expect(changes(undefined, GOAL, { kind: 'ongoing', targetDate: '' })).toEqual({
      ...NONE,
      kind: 'ongoing',
    })
    const ongoing: StoredGoal = { ...GOAL, kind: 'ongoing', targetDate: null }
    expect(changes(undefined, ongoing, { kind: 'milestone', targetDate: '2027-11-01' })).toEqual({
      ...NONE,
      kind: 'milestone',
      targetDate: '2027-11-01',
    })
  })

  it('names only the changed fields of a target', () => {
    expect(changes(first({ label: 'Lean' }))).toEqual({
      ...NONE,
      edited: [{ id: MAIN, shown, label: 'Lean' }],
    })
    expect(changes(first({ dueOn: '' }))).toEqual({
      ...NONE,
      edited: [{ id: MAIN, shown, dueOn: null }],
    })
  })

  it('sends a number again when its kind or a count gives it another meaning', () => {
    expect(changes(first({ kind: 'change', value: '5', baseline: '90' }))).toMatchObject({
      edited: [{ id: MAIN, kind: 'change', value: expect.any(Number) }],
    })
    const range: StoredGoal = {
      ...GOAL,
      targets: [
        stored(MAIN, {
          measureId: PAGES,
          kind: 'range',
          window: 'week',
          aggregation: 'sum',
          comparator: null,
          baseline: null,
          dueOn: null,
          value: 2,
          valueHi: 4,
        }),
      ],
    }
    expect(changes(first({ aggregation: 'count' }), range)).toMatchObject({
      edited: [{ aggregation: 'count', value: 2, valueHi: 4 }],
    })
  })

  it('captures a starting value only for a target that has none', () => {
    const bare: StoredGoal = { ...GOAL, targets: [stored(MAIN, { baseline: null })] }
    expect(changes(first({ kind: 'change', value: '5', baseline: '200' }), bare)).toHaveProperty(
      'edited.0.baseline',
    )
    expect(changes(first({ kind: 'change', value: '5' }))).not.toHaveProperty('edited.0.baseline')
  })

  it('names the targets removed, and adds one under a new id', () => {
    const fresh = { ...newTargetDraft('t1', PAGES), label: 'Read', value: '10' }
    expect(changes(([main]) => [main as GoalTargetDraft, fresh])).toMatchObject({
      edited: [],
      added: [{ id: NEW_ID, label: 'Read', measureId: PAGES }],
      removed: [STRETCH],
    })
  })

  it('replaces a target whose measure changed', () => {
    const result = changes(first({ measure: PAGES, value: '10', baseline: '', dueOn: '' }))
    expect(result).toMatchObject({
      edited: [],
      added: [{ id: NEW_ID, replaces: MAIN, measureId: PAGES }],
      removed: [],
    })
    expect(result).not.toHaveProperty('added.0.startsOn')
  })

  it('refuses a due date on or before the day its target starts, and a form error', () => {
    expect(changes(first({ dueOn: '2027-01-20' }))).toEqual({
      errors: { [`${MAIN}.dueOn`]: expect.stringContaining('This target counts from') },
    })
    const fresh = { ...newTargetDraft('t1', PAGES), kind: 'reach', value: '10', dueOn: TODAY }
    expect(changes((all) => [...all, fresh as GoalTargetDraft])).toEqual({
      errors: { 't1.dueOn': STARTS_TODAY_DUE_ERROR },
    })
    expect(changes(first({ value: '' }))).toHaveProperty('errors')
  })
  it('says which amount a change was turned the other way with', () => {
    const down: StoredGoal = {
      ...GOAL,
      targets: [stored(MAIN, { kind: 'change', comparator: null, value: -5 })],
    }
    const changeShown = { label: 'Main', kind: 'change', aggregation: 'latest' }
    const named = { id: MAIN, shown: { ...changeShown, amount: 5 }, value: 5 }
    expect(changes(first({ direction: 'up' }), down)).toEqual({ ...NONE, edited: [named] })
    // An amount typed here is this person's own.
    expect(changes(first({ value: '7' }), down)).toEqual({
      ...NONE,
      edited: [{ id: MAIN, shown: changeShown, value: -7 }],
    })
  })

  it('offers a due date after the day the target starts, and never before today', () => {
    const [main] = goalToDrafts(GOAL, EXISTING, DEFAULT_UNIT_PREFS) as [GoalTargetDraft]
    expect(earliestDue(GOAL, main, TODAY)).toBe(TODAY)
    expect(earliestDue(GOAL, main, '2027-01-20')).toBe('2027-01-21')
    expect(earliestDue(GOAL, newTargetDraft('t1', PAGES), TODAY)).toBe('2027-02-18')
  })
})

describe('buildGoalUpdate in another unit', () => {
  it('sends nothing for the same number written another way', () => {
    const imperial = { massUnit: 'lb', distanceUnit: 'mi' } as const
    expect(changes(first({ value: '176.40' }), GOAL, {}, imperial)).toEqual(NONE)
    expect(changes(first({ value: '176.5' }), GOAL, {}, imperial)).not.toEqual(NONE)
  })
})
