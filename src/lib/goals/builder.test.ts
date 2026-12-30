import { describe, expect, it } from 'vitest'
import { createGoalSchema } from '@/lib/schemas/goals'
import { DEFAULT_UNIT_PREFS, KG_PER_LB, KM_PER_MILE, type UnitPrefs } from '@/lib/units'
import {
  NEW_MEASURE,
  actionErrorText,
  buildGoalInput,
  draftMeasure,
  draftUnit,
  newTargetDraft,
  readsEachEntry,
  takesDueDate,
  templateMeasureOption,
  type ExistingMeasure,
  type GoalTargetDraft,
  type TargetDraft,
} from './builder'

const IMPERIAL: UnitPrefs = { massUnit: 'lb', distanceUnit: 'mi' }
const RUNS: ExistingMeasure = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Distance',
  dimension: 'distance',
  freeUnit: null,
}
const NEW_ID = '44444444-4444-4444-8444-444444444444'
const newId = (): string => NEW_ID
const ID_1 = '00000000-0000-4000-8000-000000000001'
const ID_2 = '00000000-0000-4000-8000-000000000002'

function ids(): () => string {
  let n = 0
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
}

function draft(overrides: Partial<TargetDraft>): TargetDraft {
  return { ...newTargetDraft('a'), ...overrides }
}

describe('draft helpers', () => {
  it('a maintain target on each entry reads the latest; only reach and change take a due date', () => {
    expect(readsEachEntry({ kind: 'above', window: 'entry' })).toBe(true)
    expect(readsEachEntry({ kind: 'above', window: 'week' })).toBe(false)
    expect(readsEachEntry({ kind: 'reach', window: 'entry' })).toBe(false)
    expect(takesDueDate('change')).toBe(true)
    expect(takesDueDate('range')).toBe(false)
  })

  it('names the measure a draft reads, new or existing', () => {
    expect(draftMeasure(draft({ measure: RUNS.id }), [RUNS])).toBe(RUNS)
    expect(draftMeasure(draft({ measure: 'gone' }), [RUNS])).toBeNull()
    expect(
      draftMeasure(draft({ newName: ' Pages ', newDimension: 'free', newFreeUnit: ' pp ' }), []),
    ).toEqual({ id: NEW_MEASURE, name: 'Pages', dimension: 'free', freeUnit: 'pp' })
  })
})

describe('draftUnit', () => {
  it('names the unit numbers are typed in, and none for counts or an unknown measure', () => {
    expect(draftUnit(draft({ measure: RUNS.id }), [RUNS], IMPERIAL)).toBe('mi')
    expect(draftUnit(draft({ newDimension: 'free', newFreeUnit: 'pp' }), [], IMPERIAL)).toBe('pp')
    expect(draftUnit(draft({ aggregation: 'count' }), [], IMPERIAL)).toBe('')
    expect(draftUnit(draft({ measure: 'gone' }), [RUNS], IMPERIAL)).toBe('')
  })
})

describe('buildGoalInput', () => {
  it('a new weight measure reached in lb is sent canonical, with a valid createGoal shape', () => {
    const result = buildGoalInput(
      ' Get lighter ',
      [draft({ newName: 'Weight', comparator: 'lte', value: '170', dueOn: '2027-06-01' })],
      [],
      IMPERIAL,
      newId,
    )
    expect(result).toEqual({
      input: {
        title: 'Get lighter',
        kind: 'ongoing',
        measures: [{ id: NEW_ID, name: 'Weight', dimension: 'mass' }],
        targets: [
          {
            measureId: NEW_ID,
            label: 'Weight',
            kind: 'reach',
            window: 'entry',
            aggregation: 'latest',
            comparator: 'lte',
            value: 170 * KG_PER_LB,
            dueOn: '2027-06-01',
          },
        ],
      },
    })
    expect(createGoalSchema.safeParse((result as { input: unknown }).input).success).toBe(true)
  })

  it('a decrease is a negative change from a converted baseline', () => {
    const result = buildGoalInput(
      'Lose weight',
      [draft({ newName: 'Weight', kind: 'change', direction: 'down', value: '5', baseline: '82' })],
      [],
      DEFAULT_UNIT_PREFS,
      newId,
    )
    expect(result).toMatchObject({
      input: { targets: [{ kind: 'change', value: -5, baseline: 82 }] },
    })
    expect('input' in result && 'comparator' in (result.input.targets[0] ?? {})).toBe(false)
  })

  it('an increase stays positive; a weekly miles total on an existing measure converts', () => {
    const result = buildGoalInput(
      'Run',
      [
        draft({
          measure: RUNS.id,
          label: 'Long runs',
          kind: 'change',
          direction: 'up',
          value: '2',
          baseline: '3',
        }),
        draft({
          key: 'b',
          measure: RUNS.id,
          kind: 'above',
          window: 'week',
          aggregation: 'sum',
          value: '20',
        }),
      ],
      [RUNS],
      IMPERIAL,
      newId,
    )
    expect(result).toMatchObject({
      input: {
        measures: [],
        targets: [
          { label: 'Long runs', value: 2 * KM_PER_MILE, baseline: 3 * KM_PER_MILE },
          { label: 'Distance', aggregation: 'sum', value: 20 * KM_PER_MILE },
        ],
      },
    })
  })

  it('a range on each entry reads the latest; a count is never converted; free units pass', () => {
    const result = buildGoalInput(
      'Mix',
      [
        draft({
          newName: 'Weight',
          kind: 'range',
          window: 'entry',
          aggregation: 'avg',
          value: '150',
          valueHi: '160',
        }),
        draft({
          key: 'b',
          measure: RUNS.id,
          kind: 'above',
          window: 'week',
          aggregation: 'count',
          value: '3',
        }),
        draft({
          key: 'c',
          newName: 'Reading',
          newDimension: 'free',
          newFreeUnit: 'pages',
          kind: 'below',
          value: '9',
        }),
      ],
      [RUNS],
      IMPERIAL,
      newId,
    )
    expect(result).toMatchObject({
      input: {
        measures: [
          { name: 'Weight', dimension: 'mass' },
          { name: 'Reading', dimension: 'free', freeUnit: 'pages' },
        ],
        targets: [
          {
            kind: 'range',
            aggregation: 'latest',
            value: 150 * KG_PER_LB,
            valueHi: 160 * KG_PER_LB,
          },
          { aggregation: 'count', value: 3 },
          { kind: 'below', value: 9 },
        ],
      },
    })
  })

  it('collects every field error, keyed by draft', () => {
    const result = buildGoalInput(
      '  ',
      [
        draft({ value: 'abc' }),
        draft({
          key: 'b',
          newName: 'X',
          newDimension: 'free',
          kind: 'range',
          value: '5',
          valueHi: '4',
        }),
        draft({ key: 'c', newName: 'Y', kind: 'change', value: '0', baseline: '-1' }),
        draft({ key: 'd', measure: 'gone' }),
        draft({ key: 'e', newName: 'Z', kind: 'range', value: '1', valueHi: '' }),
      ],
      [],
      DEFAULT_UNIT_PREFS,
      newId,
    )
    expect(result).toEqual({
      errors: {
        title: 'Enter a title',
        'a.newName': 'Name the measure',
        'a.value': 'Enter a number',
        'b.newFreeUnit': 'Enter a unit, such as pages',
        'b.valueHi': 'Enter a high value above the low value',
        'c.value': 'Enter a change above 0',
        'c.baseline': 'Enter 0 or more',
        'd.measure': 'Choose a measure',
        'e.valueHi': 'Enter a number',
      },
    })
  })
})

describe('template measures, checkpoints and milestones', () => {
  const RUN_OPTION = templateMeasureOption('run_distance')
  const checkpoint = (overrides: Partial<GoalTargetDraft>): GoalTargetDraft => ({
    ...newTargetDraft('c', RUN_OPTION),
    kind: 'checkpoint',
    aggregation: 'max',
    value: '10',
    dueOn: '2027-01-31',
    ...overrides,
  })

  it('a template measure is offered as template:<key> and read from the template spec', () => {
    expect(RUN_OPTION).toBe('template:run_distance')
    expect(draftMeasure(draft({ measure: RUN_OPTION }), [])).toEqual({
      id: RUN_OPTION,
      name: 'Run distance',
      dimension: 'distance',
      freeUnit: null,
    })
    expect(draftMeasure(draft({ measure: templateMeasureOption('pages_read') }), [])).toMatchObject(
      { dimension: 'free', freeUnit: 'pages' },
    )
    expect(draftMeasure(draft({ measure: 'template:nope' }), [])).toBeNull()
    expect(draftUnit(draft({ measure: RUN_OPTION }), [], IMPERIAL)).toBe('mi')
  })

  it('a checkpoint takes a due date', () => {
    expect(takesDueDate('checkpoint')).toBe(true)
  })

  it('drafts sharing a template measure send it once, keyed, under one id', () => {
    const result = buildGoalInput(
      'Run',
      [
        draft({
          measure: RUN_OPTION,
          kind: 'above',
          window: 'week',
          aggregation: 'sum',
          value: '20',
        }),
        draft({ key: 'b', measure: RUN_OPTION, label: 'Long', aggregation: 'max', value: '30' }),
        draft({
          key: 'c',
          measure: templateMeasureOption('pages_read'),
          kind: 'above',
          value: '5',
        }),
      ],
      [],
      DEFAULT_UNIT_PREFS,
      ids(),
    )
    expect(result).toMatchObject({
      input: {
        kind: 'ongoing',
        measures: [
          { id: ID_1, name: 'Run distance', dimension: 'distance', key: 'run_distance' },
          { id: ID_2, name: 'Pages read', dimension: 'free', freeUnit: 'pages', key: 'pages_read' },
        ],
        targets: [
          { measureId: ID_1, label: 'Run distance' },
          { measureId: ID_1, label: 'Long' },
          { measureId: ID_2 },
        ],
      },
    })
    const input = (result as { input: Record<string, unknown> }).input
    expect(createGoalSchema.safeParse(input).success).toBe(true)
    expect('templateKeys' in input || 'targetDate' in input).toBe(false)
  })

  it('a milestone carries its target date, template keys and a dated checkpoint', () => {
    const result = buildGoalInput('Race', [checkpoint({})], [], DEFAULT_UNIT_PREFS, ids(), {
      kind: 'milestone',
      targetDate: '2027-04-11',
      templateKeys: ['marathon'],
    })
    expect(result).toMatchObject({
      input: {
        kind: 'milestone',
        targetDate: '2027-04-11',
        templateKeys: ['marathon'],
        targets: [{ kind: 'checkpoint', comparator: 'gte', value: 10, dueOn: '2027-01-31' }],
      },
    })
    expect(createGoalSchema.safeParse((result as { input: unknown }).input).success).toBe(true)
  })

  it('a milestone needs its target date and a checkpoint its due date', () => {
    const fields = { kind: 'milestone', targetDate: '' } as const
    expect(
      buildGoalInput('Race', [checkpoint({ dueOn: '' })], [], DEFAULT_UNIT_PREFS, ids(), fields),
    ).toEqual({ errors: { targetDate: 'Choose a target date', 'c.dueOn': 'Enter a due date' } })
    expect(
      buildGoalInput('Race', [checkpoint({})], [], DEFAULT_UNIT_PREFS, ids(), {
        kind: 'milestone',
      }),
    ).toEqual({ errors: { targetDate: 'Choose a target date' } })
  })

  it('a checkpoint falls within the goal: from its start to its target date', () => {
    const fields = { kind: 'milestone', targetDate: '2027-04-04', startedOn: '2027-01-15' } as const
    const built = (dueOn: string): unknown =>
      buildGoalInput('Race', [checkpoint({ dueOn })], [], DEFAULT_UNIT_PREFS, ids(), fields)
    expect(built('2027-01-14')).toEqual({
      errors: { 'c.dueOn': 'A checkpoint cannot be before the goal starts' },
    })
    expect(built('2027-04-05')).toEqual({
      errors: { 'c.dueOn': 'A checkpoint cannot be after the target date' },
    })
    expect(built('2027-01-15')).toHaveProperty('input')
    expect(built('2027-04-04')).toHaveProperty('input')
    // Another kind of dated target is not a checkpoint.
    expect(
      buildGoalInput(
        'Race',
        [checkpoint({ kind: 'reach', dueOn: '2027-04-05' })],
        [],
        DEFAULT_UNIT_PREFS,
        ids(),
        fields,
      ),
    ).toHaveProperty('input')
  })

  it('an ongoing goal sends no target date, and no template keys when there are none', () => {
    const result = buildGoalInput(
      'Run',
      [draft({ measure: RUN_OPTION, value: '5' })],
      [],
      DEFAULT_UNIT_PREFS,
      ids(),
      { kind: 'ongoing', targetDate: '2027-04-11', templateKeys: [] },
    )
    const input = (result as { input: Record<string, unknown> }).input
    expect(input.kind).toBe('ongoing')
    expect('templateKeys' in input || 'targetDate' in input).toBe(false)
  })
})

describe('actionErrorText', () => {
  it('reads a string, a form error, the first field error, or falls back', () => {
    expect(actionErrorText('Unauthorized', 'x')).toBe('Unauthorized')
    expect(actionErrorText({ formErrors: ['Bad'], fieldErrors: {} }, 'x')).toBe('Bad')
    expect(actionErrorText({ formErrors: [], fieldErrors: { a: [], b: ['Too long'] } }, 'x')).toBe(
      'Too long',
    )
    expect(actionErrorText({}, 'x')).toBe('x')
    expect(actionErrorText(null, 'x')).toBe('x')
  })
})

describe('two targets on one new measure', () => {
  // A measure's name is unique per person, so two new-measure drafts with the
  // same name can only mean the same measure: it is sent once, under one id.
  const weekly = draft({
    newName: 'Running',
    newDimension: 'distance',
    kind: 'above',
    window: 'week',
    aggregation: 'sum',
    value: '30',
  })
  const eachRun = draft({
    key: 'b',
    newName: ' running ',
    newDimension: 'distance',
    kind: 'above',
    label: 'Each run',
    value: '8',
  })

  it('sends the measure once and points both targets at it', () => {
    const result = buildGoalInput('Run more', [weekly, eachRun], [], DEFAULT_UNIT_PREFS, ids())
    expect(result).toMatchObject({
      input: {
        measures: [{ id: ID_1, name: 'Running', dimension: 'distance' }],
        targets: [
          { measureId: ID_1, label: 'Running', value: 30 },
          { measureId: ID_1, label: 'Each run', value: 8 },
        ],
      },
    })
    if (!('input' in result)) throw new Error('expected an input')
    expect(result.input.measures).toHaveLength(1)
    expect(createGoalSchema.safeParse(result.input).success).toBe(true)
  })

  it('refuses the later draft when the same name is given another type or unit', () => {
    const asCount = { ...eachRun, newDimension: 'count' as const }
    expect(buildGoalInput('Run more', [weekly, asCount], [], DEFAULT_UNIT_PREFS, ids())).toEqual({
      errors: { 'b.newName': 'Another new measure has this name with a different type or unit' },
    })
    const pages = { ...weekly, newDimension: 'free' as const, newFreeUnit: 'pages' }
    const chapters = { ...eachRun, newDimension: 'free' as const, newFreeUnit: 'chapters' }
    expect(buildGoalInput('Read', [pages, chapters], [], DEFAULT_UNIT_PREFS, ids())).toEqual({
      errors: { 'b.newName': 'Another new measure has this name with a different type or unit' },
    })
  })

  it('leaves unnamed new measures apart, each asked for a name', () => {
    const unnamed = { ...weekly, newName: ' ' }
    const asCount = { ...eachRun, newName: '', newDimension: 'count' as const }
    expect(buildGoalInput('Run more', [unnamed, asCount], [], DEFAULT_UNIT_PREFS, ids())).toEqual({
      errors: { 'a.newName': 'Name the measure', 'b.newName': 'Name the measure' },
    })
  })

  it('keeps differently named new measures apart', () => {
    const walking = { ...eachRun, newName: 'Walking' }
    const result = buildGoalInput('Move', [weekly, walking], [], DEFAULT_UNIT_PREFS, ids())
    expect(result).toMatchObject({
      input: {
        measures: [
          { id: ID_1, name: 'Running' },
          { id: ID_2, name: 'Walking' },
        ],
        targets: [{ measureId: ID_1 }, { measureId: ID_2 }],
      },
    })
  })
})

describe('typed amounts', () => {
  const typed = (value: string): ReturnType<typeof buildGoalInput> =>
    buildGoalInput('Lighter', [draft({ newName: 'Weight', value })], [], DEFAULT_UNIT_PREFS, newId)

  it('reads a decimal comma as a decimal point', () => {
    expect(typed('82,5')).toMatchObject({ input: { targets: [{ value: 82.5 }] } })
  })

  it('refuses a number that reads two ways', () => {
    expect(typed('1.000')).toEqual({
      errors: { [`${draft({}).key}.value`]: 'Write 1000 or 1 instead of 1.000' },
    })
  })
})

describe('a counted target switched to each entry', () => {
  it('is typed and sent in the measure’s unit, since it reads the latest', () => {
    const counted: GoalTargetDraft = {
      ...newTargetDraft('t1', RUNS.id),
      kind: 'above',
      window: 'week',
      aggregation: 'count',
      value: '3',
    }
    const each: GoalTargetDraft = { ...counted, window: 'entry' }
    expect(draftUnit(counted, [RUNS], IMPERIAL)).toBe('')
    expect(draftUnit(each, [RUNS], IMPERIAL)).toBe('mi')
    expect(buildGoalInput('Run', [each], [RUNS], IMPERIAL, newId)).toMatchObject({
      input: { targets: [{ aggregation: 'latest', value: 3 * KM_PER_MILE }] },
    })
  })
})
