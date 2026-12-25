import { describe, expect, it } from 'vitest'
import { createGoalSchema, type CreateGoalInput } from '@/lib/schemas/goals'
import { createSeriesSchema } from '@/lib/schemas/series'
import { DEFAULT_UNIT_PREFS, KG_PER_LB, KM_PER_MILE, type UnitPrefs } from '@/lib/units'
import { buildGoalInput } from './builder'
import {
  composeGoal,
  habitSeriesInput,
  needsGear,
  type ComposeOptions,
  type ComposedGoal,
} from './compose'
import { GOAL_TEMPLATES, TEMPLATE_KEYS, type TemplateKey } from './templates'

const TODAY = '2026-12-08'
const RACE_DAY = '2027-04-11'
const IMPERIAL: UnitPrefs = { massUnit: 'lb', distanceUnit: 'mi' }
const BASE: ComposeOptions = { today: TODAY, prefs: DEFAULT_UNIT_PREFS }
/** Everything any template asks the person for. */
const FILLED: ComposeOptions = { ...BASE, targetDate: RACE_DAY, baselines: { body_weight: '82' } }

function ids(): () => string {
  let n = 0
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
}

/** The real path: drafts, then the builder, then the strict schema. */
function parsed(goal: ComposedGoal, prefs: UnitPrefs = DEFAULT_UNIT_PREFS): CreateGoalInput {
  const built = buildGoalInput(goal.title, goal.drafts, [], prefs, ids(), goal)
  if ('errors' in built) throw new Error(JSON.stringify(built.errors))
  return createGoalSchema.parse(built.input)
}

function first<T>(items: readonly T[]): T {
  const [item] = items
  if (item === undefined) throw new Error('empty')
  return item
}

function subsets(size: number): TemplateKey[][] {
  if (size === 0) return [[]]
  return subsets(size - 1).flatMap((head) => {
    const last = head.at(-1)
    const from = last === undefined ? 0 : TEMPLATE_KEYS.indexOf(last) + 1
    return TEMPLATE_KEYS.slice(from).map((key) => [...head, key])
  })
}

describe('composeGoal', () => {
  it('every template alone builds a goal the strict schema takes', () => {
    for (const template of GOAL_TEMPLATES) {
      const goal = composeGoal([template.key], FILLED)
      expect(goal.required).toEqual([])
      expect(goal.dropped).toEqual([])
      expect(goal.title).toBe(template.title)
      const input = parsed(goal)
      expect(input.kind).toBe(template.needsTargetDate ? 'milestone' : 'ongoing')
      expect(input.targets).toHaveLength(template.targets.length)
      expect(input.measures.map((m) => m.key)).toEqual(template.measures.map((m) => m.key))
      expect(input.templateKeys).toEqual([template.key])
    }
  })

  it('every pair and triple of templates composes into a valid goal', () => {
    const combos = [...subsets(2), ...subsets(3)]
    expect(combos).toHaveLength(28 + 56)
    for (const keys of combos) {
      const goal = composeGoal(keys, FILLED)
      const input = parsed(goal)
      expect(input.templateKeys).toEqual(keys)
      expect(new Set(input.measures.map((m) => m.key)).size).toBe(input.measures.length)
    }
  })

  it('marathon + lose weight + weekly reading is one milestone (design 4.4)', () => {
    const goal = composeGoal(['marathon', 'lose_weight', 'weekly_reading'], {
      ...FILLED,
      params: { lose_weight: { loss: 4 } },
    })
    expect(goal.title).toBe('Marathon')
    expect(goal.kind).toBe('milestone')
    expect(goal.targetDate).toBe(RACE_DAY)
    expect(goal.doneEventTitle).toBe('Marathon')
    expect(goal.habits.map((h) => h.title)).toEqual(['Run', 'Long run', 'Weigh in', 'Read'])
    expect(goal.drafts.map((d) => d.key)).toEqual([
      'marathon.0',
      'marathon.1',
      'marathon.2',
      'lose_weight.0',
      'weekly_reading.0',
    ])
    expect(goal.drafts.map((d) => d.measure)).toEqual([
      'template:run_distance',
      'template:run_distance',
      'template:run_distance',
      'template:body_weight',
      'template:pages_read',
    ])

    const input = parsed(goal)
    expect(input.kind).toBe('milestone')
    expect(input.targetDate).toBe(RACE_DAY)
    expect(input.measures).toEqual([
      expect.objectContaining({ key: 'run_distance', name: 'Run distance', dimension: 'distance' }),
      expect.objectContaining({ key: 'body_weight', name: 'Body weight', dimension: 'mass' }),
      expect.objectContaining({ key: 'pages_read', dimension: 'free', freeUnit: 'pages' }),
    ])
    const run = input.measures[0]?.id
    expect(input.targets.map((t) => [t.label, t.kind, t.value, t.dueOn])).toEqual([
      ['Weekly running distance', 'above', 30, undefined],
      ['Longest run', 'reach', 32, '2027-03-21'],
      ['Checkpoint run', 'checkpoint', 10, '2027-01-31'],
      ['Weight lost', 'change', -4, undefined],
      ['Pages read per week', 'above', 100, undefined],
    ])
    expect(input.targets.slice(0, 3).every((t) => t.measureId === run)).toBe(true)
    expect(input.targets[1]?.comparator).toBe('gte')
    expect(input.targets[3]?.baseline).toBe(82)
  })

  it('keeps both weekly floors when weekly running joins a race, and stays ongoing-first', () => {
    const goal = composeGoal(['weekly_running', 'marathon'], FILLED)
    expect(goal.title).toBe('Run every week')
    expect(goal.kind).toBe('milestone')
    expect(goal.habits.map((h) => h.title)).toEqual(['Run', 'Long run'])
    const input = parsed(goal)
    expect(input.measures).toHaveLength(1)
    expect(input.targets.filter((t) => t.window === 'week').map((t) => t.value)).toEqual([20, 30])
  })

  it('names a template once however often it is asked for', () => {
    const goal = composeGoal(['sleep_floor', 'sleep_floor'], BASE)
    expect(goal.templateKeys).toEqual(['sleep_floor'])
    expect(goal.drafts).toHaveLength(1)
  })

  it('an ongoing composition has no target date or done event, even when one is passed', () => {
    const goal = composeGoal(['weight_range', 'sleep_floor'], FILLED)
    expect(goal.kind).toBe('ongoing')
    expect(goal.targetDate).toBe('')
    expect(goal.doneEventTitle).toBeNull()
    const input = parsed(goal)
    expect(input.targetDate).toBeUndefined()
    expect(input.targets[0]).toMatchObject({ kind: 'range', value: 70, valueHi: 74 })
    expect(input.targets[1]).toMatchObject({ kind: 'above', aggregation: 'latest', value: 420 })
  })

  it('nothing chosen is an empty ongoing draft', () => {
    expect(composeGoal([], BASE)).toEqual({
      title: '',
      kind: 'ongoing',
      targetDate: '',
      templateKeys: [],
      drafts: [],
      habits: [],
      doneEventTitle: null,
      required: [],
      dropped: [],
    })
  })

  it('asks for the weight baseline instead of inventing one', () => {
    for (const baselines of [undefined, {}, { body_weight: '  ' }]) {
      const goal = composeGoal(['lose_weight'], { ...BASE, baselines })
      expect(goal.drafts[0]).toMatchObject({ kind: 'change', direction: 'down', baseline: '' })
      expect(goal.required).toEqual([
        { field: 'baseline', draftKey: 'lose_weight.0', label: 'Weight lost' },
      ])
      const built = buildGoalInput(goal.title, goal.drafts, [], DEFAULT_UNIT_PREFS, ids(), goal)
      expect(built).toEqual({ errors: { 'lose_weight.0.baseline': 'Enter a number' } })
    }
    const filled = composeGoal(['lose_weight'], { ...BASE, baselines: { body_weight: ' 82 ' } })
    expect(filled.drafts[0]?.baseline).toBe('82')
    expect(filled.required).toEqual([])
  })

  it('asks for the target date of a milestone, leaving its dated targets undated', () => {
    const goal = composeGoal(['ten_k'], BASE)
    expect(goal.kind).toBe('milestone')
    expect(goal.targetDate).toBe('')
    expect(goal.required).toEqual([{ field: 'targetDate', draftKey: null, label: 'Target date' }])
    expect(goal.drafts.map((d) => d.dueOn)).toEqual(['', '', ''])
    expect(goal.dropped).toEqual([])
    const built = buildGoalInput(goal.title, goal.drafts, [], DEFAULT_UNIT_PREFS, ids(), goal)
    expect(built).toEqual({
      errors: { targetDate: 'Choose a target date', 'ten_k.2.dueOn': 'Enter a due date' },
    })
  })

  it('drops a dated target that would be due today or earlier, and says which', () => {
    // The marathon checkpoint is due 10 weeks out: 2027-01-31.
    const dueToday = composeGoal(['marathon'], { ...FILLED, today: '2027-01-31' })
    expect(dueToday.drafts.map((d) => d.label)).toEqual(['Weekly running distance', 'Longest run'])
    expect(dueToday.dropped).toEqual([
      {
        templateKey: 'marathon',
        label: 'Checkpoint run',
        dueOn: '2027-01-31',
        reason: 'Its due date, 2027-01-31, is not after today.',
      },
    ])
    expect(parsed(dueToday).targets).toHaveLength(2)

    const dayBefore = composeGoal(['marathon'], { ...FILLED, today: '2027-01-30' })
    expect(dayBefore.dropped).toEqual([])
    expect(dayBefore.drafts).toHaveLength(3)

    const late = composeGoal(['marathon'], { ...FILLED, today: '2027-04-01' })
    expect(late.dropped.map((d) => [d.label, d.dueOn])).toEqual([
      ['Longest run', '2027-03-21'],
      ['Checkpoint run', '2027-01-31'],
    ])
    expect(late.drafts.map((d) => d.key)).toEqual(['marathon.0'])
  })

  it('resolves relative due dates across a year boundary', () => {
    const goal = composeGoal(['half_marathon'], {
      ...BASE,
      today: '2026-11-01',
      targetDate: '2027-01-10',
    })
    expect(goal.drafts.map((d) => d.dueOn)).toEqual(['', '2026-12-27', '2026-11-29'])
  })

  it('shows template numbers in the person’s units, and they come back canonical', () => {
    const goal = composeGoal(['marathon', 'lose_weight'], {
      ...FILLED,
      prefs: IMPERIAL,
      baselines: { body_weight: '180' },
    })
    expect(goal.drafts.map((d) => d.value)).toEqual(['18.64', '19.88', '6.21', '11'])
    const input = parsed(goal, IMPERIAL)
    expect(input.targets[0]?.value).toBeCloseTo(18.64 * KM_PER_MILE, 10)
    expect(input.targets[3]).toMatchObject({ value: -11 * KG_PER_LB, baseline: 180 * KG_PER_LB })
  })

  it('takes canonical parameter values per template, so two parts never clash', () => {
    const goal = composeGoal(['weekly_running', 'half_marathon', 'weight_range'], {
      ...FILLED,
      params: {
        weekly_running: { weekly: 12 },
        half_marathon: { weekly: 25 },
        weight_range: { hi: 80 },
      },
    })
    expect(goal.drafts.map((d) => [d.key, d.value, d.valueHi])).toEqual([
      ['weekly_running.0', '12', ''],
      ['half_marathon.0', '25', ''],
      ['half_marathon.1', '18', ''],
      ['half_marathon.2', '10', ''],
      ['weight_range.0', '70', '80'],
    ])
  })
})

describe('habitSeriesInput', () => {
  it('turns every suggested habit into a tracked series the series schema takes', () => {
    for (const template of GOAL_TEMPLATES) {
      for (const habit of template.habits) {
        const input = habitSeriesInput(habit)
        expect(createSeriesSchema.safeParse(input).success).toBe(true)
        expect(input).toMatchObject({ title: habit.title, tracked: true })
      }
    }
  })

  it('a weekly habit carries its weekdays, a daily one none', () => {
    const run = first(composeGoal(['weekly_running'], BASE).habits)
    expect(habitSeriesInput(run)).toEqual({
      title: 'Run',
      freq: 'weekly',
      weekdays: [2, 4, 0],
      startMinutes: run.startMinutes,
      durationMin: run.durationMin,
      tracked: true,
      weeklyTarget: 3,
    })
    const read = first(composeGoal(['weekly_reading'], BASE).habits)
    expect(habitSeriesInput(read)).toEqual({
      title: 'Read',
      freq: 'daily',
      startMinutes: read.startMinutes,
      durationMin: read.durationMin,
      tracked: true,
      weeklyTarget: 5,
    })
  })
})

describe('composeGoal: habits that need gear', () => {
  const RUNNING: readonly TemplateKey[] = ['weekly_running', 'ten_k', 'half_marathon', 'marathon']
  const TREADMILL = { ...FILLED, gear: ['treadmill'] }
  const titles = (keys: readonly TemplateKey[], options: ComposeOptions): string[] =>
    composeGoal(keys, options).habits.map((habit) => habit.title)

  it.each(RUNNING)('offers the treadmill run on %s to someone with a treadmill', (key) => {
    expect(titles([key], TREADMILL).at(-1)).toBe('Treadmill run')
  })

  it.each(RUNNING)('leaves it out of %s without one', (key) => {
    for (const options of [FILLED, { ...FILLED, gear: [] }, { ...FILLED, gear: ['bike'] }]) {
      expect(titles([key], options)).not.toContain('Treadmill run')
    }
  })

  it('changes nothing else about the goal', () => {
    const without = composeGoal(['marathon'], FILLED)
    const withGear = composeGoal(['marathon'], TREADMILL)
    expect(withGear.habits.slice(0, -1)).toEqual(without.habits)
    expect({ ...withGear, habits: [] }).toEqual({ ...without, habits: [] })
  })

  it('offers it on no other template', () => {
    const others = TEMPLATE_KEYS.filter((key) => !RUNNING.includes(key))
    for (const key of others) expect(titles([key], TREADMILL)).not.toContain('Treadmill run')
  })

  it('gives it once across two running templates', () => {
    const habits = titles(['weekly_running', 'marathon'], TREADMILL)
    expect(habits.filter((title) => title === 'Treadmill run')).toHaveLength(1)
  })
})

describe('needsGear', () => {
  it('is true only for a habit that names some gear', () => {
    const run = first(composeGoal(['weekly_running'], BASE).habits)
    expect(needsGear(run)).toBe(false)
    expect(needsGear({ ...run, needs: [] })).toBe(false)
    expect(needsGear({ ...run, needs: ['treadmill'] })).toBe(true)
  })
})
