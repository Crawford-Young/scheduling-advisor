import { describe, expect, it } from 'vitest'
import { PULL_UP_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import {
  sessionRouteSchema,
  type Dose,
  type SessionItem,
  type SessionRoute,
} from '@/lib/schemas/session-plan'
import {
  blankExercise,
  blankPart,
  blankPlan,
  buildRoute,
  draftDose,
  exerciseDraftOf,
  swapExercise,
  withDoseKind,
  type DoseDraft,
  type ExerciseDraft,
  type PartDraft,
  type PlanDraftProblem,
} from '@/lib/session-plan-draft'

// The hand editor's draft (cybond-specs#2). Two promises matter most: an
// exercise nobody touched comes back as the object it was, and whatever
// `buildRoute` answers as a route is one the schema accepts.

const SETS: Dose = { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 }
const HOLD: Dose = { kind: 'hold', holds: 2, holdSec: 45 }
const DURATION: Dose = { kind: 'duration', minutes: 1.5 }
const INTERVALS: Dose = { kind: 'intervals', rounds: 6, workSec: 20, restSec: 40 }
const CIRCUIT: Dose = {
  kind: 'circuit',
  rounds: 4,
  restSec: 0,
  perSide: false,
  parts: [
    { id: 'part-a', name: ' Swing ', dose: { kind: 'duration', minutes: 0.5 } },
    {
      id: 'part-b',
      name: 'Carry',
      dose: { kind: 'hold', holds: 1, holdSec: 30, restSec: 0 },
      cues: ['Tall\nand slow'],
      diagram: PULL_UP_DIAGRAM,
    },
  ],
}

function item(overrides: Partial<SessionItem> = {}): SessionItem {
  return { id: 'item-a', name: 'Goblet squat', dose: SETS, cues: ['Sit back'], ...overrides }
}

function routeOf(...items: SessionItem[]): SessionRoute {
  return { id: 'route-a', name: 'Weights', items: items as SessionRoute['items'] }
}

function edit(draft: ExerciseDraft, changes: Partial<ExerciseDraft>): ExerciseDraft {
  return { ...draft, ...changes }
}

function editDose(draft: ExerciseDraft, changes: Partial<DoseDraft>): ExerciseDraft {
  return { ...draft, dose: { ...draft.dose, ...changes } }
}

function editPart(draft: ExerciseDraft, index: number, changes: Partial<PartDraft>): ExerciseDraft {
  return {
    ...draft,
    parts: draft.parts.map((part, i) => (i === index ? { ...part, ...changes } : part)),
  }
}

function built(route: SessionRoute, drafts: readonly ExerciseDraft[]): SessionRoute {
  const result = buildRoute(route, drafts)
  if (!('route' in result)) throw new Error(`no route: ${result.problem.message}`)
  return result.route
}

function problemOf(drafts: readonly ExerciseDraft[]): PlanDraftProblem {
  const result = buildRoute(routeOf(item()), drafts)
  if (!('problem' in result)) throw new Error('expected a problem, got a route')
  return result.problem
}

/** The one exercise `draft` builds to. */
function builtOne(draft: ExerciseDraft): SessionItem {
  return built(routeOf(item()), [draft]).items[0]!
}

/** A draft of `dose` with a rename, so it is rebuilt rather than handed back. */
function renamed(dose: Dose, overrides: Partial<SessionItem> = {}): ExerciseDraft {
  return edit(exerciseDraftOf(item({ dose, ...overrides })), { name: 'Renamed' })
}

describe('exerciseDraftOf', () => {
  it('holds the numbers as strings, the cues one per line and the source itself', () => {
    const source = item({ cues: ['Sit back', 'Knees out'], variant: 'Tempo' })
    const draft = exerciseDraftOf(source)

    expect(draft.id).toBe('item-a')
    expect(draft.name).toBe('Goblet squat')
    expect(draft.variant).toBe('Tempo')
    expect(draft.cues).toBe('Sit back\nKnees out')
    expect(draft.dose).toMatchObject({
      kind: 'sets',
      sets: '3',
      repsMin: '5',
      repsMax: '8',
      restSec: '90',
      weight: '',
      perSide: false,
    })
    expect(draft.parts).toEqual([])
    expect(draft.source).toBe(source)
  })

  it('tells rest 0 from no rest', () => {
    const zero = exerciseDraftOf(item({ dose: { ...HOLD, restSec: 0 } }))
    const absent = exerciseDraftOf(item({ dose: HOLD }))

    expect(zero.dose.restSec).toBe('0')
    expect(absent.dose.restSec).toBe('')
  })

  it('drafts a circuit’s parts, each with its own source', () => {
    const source = item({ dose: CIRCUIT })
    const draft = exerciseDraftOf(source)

    expect(draft.dose).toMatchObject({ kind: 'circuit', rounds: '4', restSec: '0' })
    expect(draft.parts.map((part) => part.id)).toEqual(['part-a', 'part-b'])
    expect(draft.parts[0]?.dose).toMatchObject({ kind: 'duration', minutes: '0.5' })
    expect(draft.parts[1]?.source).toBe(source.dose.kind === 'circuit' && source.dose.parts[1])
  })
})

describe('untouched in, identical out', () => {
  const UNTOUCHED: readonly (readonly [string, SessionItem])[] = [
    ['sets', item()],
    ['sets with perSide false', item({ dose: { ...SETS, perSide: false } })],
    ['sets with rest 0 and a weight', item({ dose: { ...SETS, restSec: 0, weight: ' 10 kg ' } })],
    ['holds with no rest', item({ dose: HOLD })],
    ['holds with rest 0', item({ dose: { ...HOLD, restSec: 0 } })],
    ['time', item({ dose: DURATION })],
    ['time with an effort', item({ dose: { ...DURATION, effort: 'easy ' } })],
    ['intervals', item({ dose: { ...INTERVALS, restSec: 0, workEffort: 'hard' } })],
    ['circuit', item({ dose: CIRCUIT })],
    ['cues holding a newline', item({ cues: ['Brace\nthen lift'] })],
    ['untrimmed text', item({ name: '  Squat  ', cues: ['  low  '], variant: ' Box ' })],
    ['a diagram', item({ diagram: PULL_UP_DIAGRAM })],
  ]

  it.each(UNTOUCHED)('hands back the source object: %s', (_label, source) => {
    const route = routeOf(source)
    const result = built(route, [exerciseDraftOf(source)])

    expect(result.items[0]).toBe(source)
    expect(result).toEqual(route)
  })

  it('keeps a key the editor has never heard of', () => {
    const source = { ...item(), tempo: '3-1-1' } as SessionItem

    expect(built(routeOf(source), [exerciseDraftOf(source)]).items[0]).toBe(source)
  })

  it('hands back the source when an edit is put back', () => {
    const source = item({ cues: ['Brace\nthen lift'] })
    const draft = exerciseDraftOf(source)
    const changedAndBack = edit(edit(draft, { name: 'Other' }), { name: draft.name })

    expect(built(routeOf(source), [changedAndBack]).items[0]).toBe(source)
  })

  it('leaves the other exercises alone when one changes', () => {
    const first = item()
    const second = item({ id: 'item-b', name: ' Row ', dose: CIRCUIT })
    const route = built(routeOf(first, second), [
      editDose(exerciseDraftOf(first), { sets: '4' }),
      exerciseDraftOf(second),
    ])

    expect(route.items[0]).not.toBe(first)
    expect(route.items[1]).toBe(second)
  })

  it('leaves the other parts of a changed circuit alone', () => {
    const source = item({ dose: CIRCUIT })
    const changed = builtOne(editPart(exerciseDraftOf(source), 0, { name: 'Snatch' }))

    if (changed.dose.kind !== 'circuit' || source.dose.kind !== 'circuit') throw new Error('kind')
    expect(changed.dose.parts[0]).toStrictEqual({
      id: 'part-a',
      name: 'Snatch',
      dose: { kind: 'duration', minutes: 0.5 },
    })
    expect(changed.dose.parts[1]).toBe(source.dose.parts[1])
  })

  it('reorders and removes without rebuilding', () => {
    const a = item()
    const b = item({ id: 'item-b', name: 'Row' })
    const c = item({ id: 'item-c', name: 'Press' })
    const route = built(routeOf(a, b, c), [exerciseDraftOf(c), exerciseDraftOf(a)])

    expect(route.id).toBe('route-a')
    expect(route.name).toBe('Weights')
    expect(route.items).toHaveLength(2)
    expect(route.items[0]).toBe(c)
    expect(route.items[1]).toBe(a)
  })
})

describe('a changed exercise', () => {
  it('is trimmed, with one cue per non-blank line', () => {
    const draft = edit(exerciseDraftOf(item()), {
      name: '  Front squat  ',
      variant: '  Box  ',
      cues: '  Sit back \n\n   \nKnees out\n',
    })

    expect(builtOne(draft)).toStrictEqual({
      id: 'item-a',
      name: 'Front squat',
      variant: 'Box',
      cues: ['Sit back', 'Knees out'],
      dose: { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 },
    })
  })

  it('keeps its id and its diagram', () => {
    const source = item({ diagram: PULL_UP_DIAGRAM })
    const changed = builtOne(edit(exerciseDraftOf(source), { name: 'Chin-up' }))

    expect(changed.id).toBe('item-a')
    expect(changed.diagram).toEqual(PULL_UP_DIAGRAM)
  })

  it('leaves out an emptied variant and weight', () => {
    const source = item({ variant: 'Box', dose: { ...SETS, weight: '10 kg' } })
    const draft = editDose(edit(exerciseDraftOf(source), { variant: '   ' }), { weight: ' ' })
    const changed = builtOne(draft)

    expect(changed).not.toHaveProperty('variant')
    expect(changed.dose).not.toHaveProperty('weight')
  })

  it('trims a weight and an effort', () => {
    expect(builtOne(editDose(renamed(SETS), { weight: ' red band ' })).dose).toMatchObject({
      weight: 'red band',
    })
    expect(builtOne(editDose(renamed(DURATION), { effort: ' easy ' })).dose).toStrictEqual({
      kind: 'duration',
      minutes: 1.5,
      effort: 'easy',
    })
    expect(
      builtOne(editDose(renamed(INTERVALS), { workEffort: ' hard ', restEffort: '  ' })).dose,
    ).toStrictEqual({ kind: 'intervals', rounds: 6, workSec: 20, restSec: 40, workEffort: 'hard' })
  })

  it.each([
    ['holds', HOLD],
    ['circuit', CIRCUIT],
  ] as const)('leaves out an emptied rest on %s', (_label, dose) => {
    expect(builtOne(editDose(renamed(dose), { restSec: '' })).dose).not.toHaveProperty('restSec')
  })

  it.each([
    ['sets', SETS],
    ['intervals', INTERVALS],
  ] as const)('requires a rest on %s', (_label, dose) => {
    expect(problemOf([editDose(renamed(dose), { restSec: '' })]).field).toBe('restSec')
  })

  it('writes a rest of 0 that was typed', () => {
    expect(builtOne(editDose(renamed(HOLD), { restSec: '0' })).dose).toMatchObject({ restSec: 0 })
  })

  it.each([
    ['sets', SETS],
    ['holds', HOLD],
    ['time', DURATION],
    ['intervals', INTERVALS],
    ['circuit', CIRCUIT],
  ] as const)('has perSide only when it is on: %s', (_label, dose) => {
    const on = renamed({ ...dose, perSide: true })

    expect(builtOne(on).dose).toMatchObject({ perSide: true })
    expect(builtOne(editDose(on, { perSide: false })).dose).not.toHaveProperty('perSide')
  })

  it.each([
    ['sets', { ...SETS, perSide: false, weight: '25 lb ' }],
    ['holds', { ...HOLD, perSide: false }],
    ['time', { ...DURATION, perSide: false, effort: ' easy' }],
    ['intervals', { ...INTERVALS, perSide: false }],
    ['circuit', CIRCUIT],
  ] as const)(
    'hands back the stored dose when only the words around it changed: %s',
    (_l, dose) => {
      const source = item({ dose, variant: 'Tempo' })
      const draft = exerciseDraftOf(source)

      for (const change of [{ name: 'Renamed' }, { variant: '' }, { cues: 'Slow down' }]) {
        const changed = builtOne(edit(draft, change))
        expect(changed).not.toBe(source)
        expect(changed.dose).toBe(source.dose)
      }
    },
  )

  it('hands back the stored dose of a renamed circuit part', () => {
    const dose = { ...HOLD, perSide: false } as const
    const source = item({
      dose: { kind: 'circuit', rounds: 2, parts: [{ id: 'a', name: 'A', dose }] },
    })
    const changed = builtOne(editPart(exerciseDraftOf(source), 0, { name: 'B' }))

    if (changed.dose.kind !== 'circuit') throw new Error('kind')
    expect(changed.dose.parts[0]).toMatchObject({ name: 'B' })
    expect(changed.dose.parts[0]?.dose).toBe(dose)
  })

  it('takes minutes as a decimal', () => {
    expect(builtOne(editDose(renamed(DURATION), { minutes: '2.25' })).dose).toMatchObject({
      minutes: 2.25,
    })
  })

  it('leaves out a part’s emptied cues and keeps its diagram', () => {
    const changed = builtOne(editPart(exerciseDraftOf(item({ dose: CIRCUIT })), 1, { cues: ' \n' }))

    if (changed.dose.kind !== 'circuit') throw new Error('kind')
    const part = changed.dose.parts[1]
    expect(part?.cues ?? []).toEqual([])
    expect(part?.id).toBe('part-b')
    expect(part?.diagram).toEqual(PULL_UP_DIAGRAM)
  })
})

describe('adding', () => {
  it('starts a blank exercise at 3 sets of 8 to 12, rest 60, with a new id', () => {
    const blank = blankExercise()

    expect(blank.name).toBe('')
    expect(blank.variant).toBe('')
    expect(blank.cues).toBe('')
    expect(blank.parts).toEqual([])
    expect(blank.source).toBeNull()
    expect(blank.dose).toMatchObject({
      kind: 'sets',
      sets: '3',
      repsMin: '8',
      repsMax: '12',
      restSec: '60',
      weight: '',
      perSide: false,
    })
    expect(blank.id).not.toBe('')
    expect(blankExercise().id).not.toBe(blank.id)
  })

  it('appends a named blank exercise that passes the schema', () => {
    const source = item()
    const added = edit(blankExercise(), { name: 'Plank' })
    const route = built(routeOf(source), [exerciseDraftOf(source), added])

    expect(route.items[0]).toBe(source)
    expect(route.items[1]).toStrictEqual({
      id: added.id,
      name: 'Plank',
      cues: [],
      dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 60 },
    })
    expect(sessionRouteSchema.safeParse(route).success).toBe(true)
  })

  it('starts a blank part with a new id and nothing named', () => {
    const part = blankPart()

    expect(part.name).toBe('')
    expect(part.cues).toBe('')
    expect(part.source).toBeNull()
    expect(part.dose.kind).not.toBe('circuit')
    expect(blankPart().id).not.toBe(part.id)
  })

  it('builds a new circuit from a named blank part', () => {
    const blank = blankExercise()
    const circuit: ExerciseDraft = {
      ...blank,
      name: 'Finisher',
      dose: withDoseKind(blank.dose, 'circuit'),
      parts: [{ ...blankPart(), name: 'Swing' }],
    }
    const route = built(routeOf(item()), [circuit])

    expect(route.items[0]!.dose).toMatchObject({ kind: 'circuit', rounds: 3 })
    expect(sessionRouteSchema.safeParse(route).success).toBe(true)
  })

  it('seeds a first plan with one new route named Main', () => {
    const [route] = blankPlan().routes

    expect(blankPlan().routes).toHaveLength(1)
    expect(route?.name).toBe('Main')
    expect(route?.id).not.toBe('')
    expect(blankPlan().routes[0]?.id).not.toBe(route?.id)
  })
})

describe('swapExercise', () => {
  it('is a new, unnamed exercise with the same dose', () => {
    const draft = exerciseDraftOf(
      item({ variant: 'Box', diagram: PULL_UP_DIAGRAM, dose: { ...SETS, weight: '10 kg' } }),
    )
    const swapped = swapExercise(draft)

    expect(swapped.id).not.toBe(draft.id)
    expect(swapped.name).toBe('')
    expect(swapped.variant).toBe('')
    expect(swapped.cues).toBe('')
    expect(swapped.source).toBeNull()
    expect(swapped.dose).toEqual(draft.dose)
  })

  it('keeps a circuit’s parts', () => {
    const draft = exerciseDraftOf(item({ dose: CIRCUIT }))

    expect(swapExercise(draft).parts).toEqual(draft.parts)
  })

  it('builds without the old id, variant, cues or diagram', () => {
    const source = item({ variant: 'Box', diagram: PULL_UP_DIAGRAM })
    const swapped = edit(swapExercise(exerciseDraftOf(source)), { name: 'Lunge' })

    expect(builtOne(swapped)).toStrictEqual({ id: swapped.id, name: 'Lunge', cues: [], dose: SETS })
  })

  it('asks for a name before it can be built', () => {
    const swapped = swapExercise(exerciseDraftOf(item()))

    expect(problemOf([swapped])).toEqual({
      itemId: swapped.id,
      partId: null,
      field: 'name',
      message: 'Give the exercise a name.',
    })
  })
})

describe('withDoseKind', () => {
  const emptyFrom = (dose: Dose): DoseDraft => exerciseDraftOf(item({ dose })).dose

  it('fills empty sets fields with 3 sets of 8 to 12, rest 60', () => {
    expect(withDoseKind(emptyFrom(DURATION), 'sets')).toMatchObject({
      kind: 'sets',
      sets: '3',
      repsMin: '8',
      repsMax: '12',
      restSec: '60',
    })
  })

  it('fills empty holds, time and interval fields', () => {
    const sets = emptyFrom(DURATION)

    expect(withDoseKind(sets, 'hold')).toMatchObject({ kind: 'hold', holds: '3', holdSec: '30' })
    expect(withDoseKind(emptyFrom(HOLD), 'duration')).toMatchObject({
      kind: 'duration',
      minutes: '10',
    })
    expect(withDoseKind(emptyFrom(DURATION), 'intervals')).toMatchObject({
      kind: 'intervals',
      rounds: '8',
      workSec: '30',
      restSec: '60',
    })
    expect(withDoseKind(emptyFrom(DURATION), 'circuit')).toMatchObject({
      kind: 'circuit',
      rounds: '3',
    })
  })

  it('keeps what was typed, there and back', () => {
    const typed = emptyFrom({ ...SETS, restSec: 15, weight: '10 kg', perSide: true })
    const holds = withDoseKind(typed, 'hold')

    expect(holds).toMatchObject({ restSec: '15', weight: '10 kg', perSide: true })
    expect(withDoseKind(holds, 'sets')).toMatchObject({
      sets: '3',
      repsMin: '5',
      repsMax: '8',
      restSec: '15',
      weight: '10 kg',
      perSide: true,
    })
  })

  it('builds only the new kind’s keys', () => {
    const draft = renamed({ ...SETS, weight: '10 kg' })
    const time = edit(draft, { dose: withDoseKind(draft.dose, 'duration') })

    expect(builtOne(time).dose).toStrictEqual({ kind: 'duration', minutes: 10 })
  })
})

describe('bounds', () => {
  interface Whole {
    readonly dose: Dose
    readonly field: keyof DoseDraft & PlanDraftProblem['field']
    readonly min: number
    readonly max: number
  }
  const WHOLE: readonly Whole[] = [
    { dose: SETS, field: 'sets', min: 1, max: 20 },
    { dose: { ...SETS, repsMax: 500 }, field: 'repsMin', min: 1, max: 500 },
    { dose: { ...SETS, repsMin: 1 }, field: 'repsMax', min: 1, max: 500 },
    { dose: SETS, field: 'restSec', min: 0, max: 3600 },
    { dose: HOLD, field: 'holds', min: 1, max: 20 },
    { dose: HOLD, field: 'holdSec', min: 1, max: 3600 },
    { dose: HOLD, field: 'restSec', min: 0, max: 3600 },
    { dose: INTERVALS, field: 'rounds', min: 1, max: 100 },
    { dose: INTERVALS, field: 'workSec', min: 1, max: 3600 },
    { dose: INTERVALS, field: 'restSec', min: 0, max: 3600 },
    { dose: CIRCUIT, field: 'rounds', min: 1, max: 100 },
    { dose: CIRCUIT, field: 'restSec', min: 0, max: 3600 },
  ]

  it.each(WHOLE)('$dose.kind $field takes $min to $max', ({ dose, field, min, max }) => {
    for (const value of [min, max]) {
      const route = built(routeOf(item()), [editDose(renamed(dose), { [field]: `${value}` })])
      expect(route.items[0]!.dose).toMatchObject({ [field]: value })
      expect(sessionRouteSchema.safeParse(route).success).toBe(true)
    }
  })

  it.each(WHOLE)('$dose.kind $field refuses anything else', ({ dose, field, min, max }) => {
    const refused = [`${min - 1}`, `${max + 1}`, `${min}.5`, 'many']
    for (const value of refused) {
      const draft = editDose(renamed(dose), { [field]: value })
      const problem = problemOf([draft])
      expect(problem, value).toMatchObject({ itemId: 'item-a', partId: null, field })
      expect(problem.message).toContain(`${max}`)
      expect(problem.message).toMatch(new RegExp(`\\b${min}\\b`))
    }
  })

  it('names the field and the range', () => {
    expect(problemOf([editDose(renamed(SETS), { sets: '21' })]).message).toBe(
      'Sets must be a whole number from 1 to 20.',
    )
  })

  it.each([
    ['sets', SETS, 'sets'],
    ['reps', SETS, 'repsMin'],
    ['holds', HOLD, 'holds'],
    ['time', DURATION, 'minutes'],
    ['intervals', INTERVALS, 'workSec'],
    ['circuit', CIRCUIT, 'rounds'],
  ] as const)('refuses an empty required number: %s', (_label, dose, field) => {
    expect(problemOf([editDose(renamed(dose), { [field]: '' })]).field).toBe(field)
  })

  it('takes minutes from one second to a whole day', () => {
    for (const value of [1 / 60, 1440]) {
      const draft = editDose(renamed(DURATION), { minutes: `${value}` })
      expect(builtOne(draft).dose).toMatchObject({ minutes: value })
    }
    for (const value of ['0', '0.001', '1440.5', '-1', 'ten']) {
      const problem = problemOf([editDose(renamed(DURATION), { minutes: value })])
      expect(problem.field, value).toBe('minutes')
      expect(problem.message).toContain('1440')
    }
  })

  it('wants the highest reps at least the lowest', () => {
    expect(problemOf([editDose(renamed(SETS), { repsMin: '9', repsMax: '8' })])).toMatchObject({
      field: 'repsMax',
      message: 'The highest reps must be at least the lowest.',
    })
    expect(builtOne(editDose(renamed(SETS), { repsMin: '8', repsMax: '8' })).dose).toMatchObject({
      repsMin: 8,
      repsMax: 8,
    })
  })

  const TEXT: readonly (readonly [
    PlanDraftProblem['field'],
    number,
    (value: string) => ExerciseDraft,
  ])[] = [
    ['name', 100, (value) => edit(renamed(SETS), { name: value })],
    ['variant', 100, (value) => edit(renamed(SETS), { variant: value })],
    ['cues', 200, (value) => edit(renamed(SETS), { cues: `ok\n${value}` })],
    ['weight', 50, (value) => editDose(renamed(SETS), { weight: value })],
    ['effort', 100, (value) => editDose(renamed(DURATION), { effort: value })],
    ['workEffort', 100, (value) => editDose(renamed(INTERVALS), { workEffort: value })],
    ['restEffort', 100, (value) => editDose(renamed(INTERVALS), { restEffort: value })],
  ]

  it.each(TEXT)('%s holds at most %i characters, counted after trimming', (field, max, draftOf) => {
    const fits = built(routeOf(item()), [draftOf(`  ${'x'.repeat(max)}  `)])
    expect(sessionRouteSchema.safeParse(fits).success).toBe(true)

    const problem = problemOf([draftOf('x'.repeat(max + 1))])
    expect(problem.field).toBe(field)
    expect(problem.message).toContain(`${max}`)
  })

  it('says how long a cue may be', () => {
    expect(problemOf([edit(renamed(SETS), { cues: 'x'.repeat(201) })]).message).toBe(
      'Each cue can be at most 200 characters.',
    )
  })

  it('takes 10 cues, not counting blank lines, and refuses 11', () => {
    const lines = (count: number): string => Array.from({ length: count }, () => 'cue').join('\n\n')

    expect(builtOne(edit(renamed(SETS), { cues: lines(10) })).cues).toHaveLength(10)
    const problem = problemOf([edit(renamed(SETS), { cues: lines(11) })])
    expect(problem.field).toBe('cues')
    expect(problem.message).toContain('10')
  })

  it('refuses a name of only spaces', () => {
    expect(problemOf([edit(renamed(SETS), { name: '   ' })])).toMatchObject({
      field: 'name',
      message: 'Give the exercise a name.',
    })
  })

  it('names the part at fault', () => {
    const draft = exerciseDraftOf(item({ dose: CIRCUIT }))
    const unnamed = problemOf([editPart(draft, 1, { name: ' ' })])

    expect(unnamed).toMatchObject({ itemId: 'item-a', partId: 'part-b', field: 'name' })
    const second = draft.parts[1]
    if (second === undefined) throw new Error('no part')
    const long = problemOf([editPart(draft, 1, { dose: { ...second.dose, holdSec: '3601' } })])
    expect(long).toMatchObject({ partId: 'part-b', field: 'holdSec' })
  })

  it("reports a circuit's own cues before its parts, as on screen", () => {
    const draft = editPart(exerciseDraftOf(item({ dose: CIRCUIT })), 0, { name: '' })
    expect(problemOf([edit(draft, { cues: 'x'.repeat(2000) })]).field).toBe('cues')
  })

  it('reports the first problem in list order', () => {
    const first = edit(renamed(SETS), { name: '' })
    const second = edit(exerciseDraftOf(item({ id: 'item-b' })), { name: '' })

    expect(problemOf([first, second]).itemId).toBe('item-a')
    expect(problemOf([second, first]).itemId).toBe('item-b')

    const circuit = exerciseDraftOf(item({ dose: CIRCUIT }))
    const bothParts = editPart(editPart(circuit, 0, { name: '' }), 1, { name: '' })
    expect(problemOf([bothParts]).partId).toBe('part-a')
  })

  it('never answers a route the schema would refuse', () => {
    const many = (count: number): ExerciseDraft[] =>
      Array.from({ length: count }, () => ({ ...blankExercise(), name: 'Squat' }))
    const circuit = exerciseDraftOf(item({ dose: CIRCUIT }))
    const tooManyParts = edit(circuit, {
      parts: Array.from({ length: 21 }, () => ({ ...blankPart(), name: 'Swing' })),
    })

    expect(built(routeOf(item()), many(50)).items).toHaveLength(50)
    for (const drafts of [[], many(51), [edit(circuit, { parts: [] })], [tooManyParts]]) {
      expect(buildRoute(routeOf(item()), drafts)).not.toHaveProperty('route')
    }
  })
})

describe('draftDose', () => {
  it('reads the typed dose, whatever else in the exercise is wrong', () => {
    const draft = edit(editDose(exerciseDraftOf(item({ dose: SETS })), { sets: '4' }), { name: '' })
    expect(draftDose(draft)).toEqual({ ...SETS, sets: 4 })
  })

  it('has no dose while one of its own numbers does not fit', () => {
    expect(draftDose(editDose(exerciseDraftOf(item({ dose: SETS })), { sets: 'x' }))).toBeNull()
  })

  it('still counts the rounds of a circuit with an unfinished exercise', () => {
    const draft = editPart(exerciseDraftOf(item({ dose: CIRCUIT })), 0, { name: '' })
    expect(draftDose(draft)).toMatchObject({ kind: 'circuit' })
  })
})

describe('typed minutes', () => {
  const typed = (minutes: string): ExerciseDraft => editDose(renamed(DURATION), { minutes })

  it('reads a decimal comma as a decimal point', () => {
    expect(builtOne(typed('22,5')).dose).toMatchObject({ minutes: 22.5 })
  })

  it('says what to type for a number that reads two ways', () => {
    expect(problemOf([typed('1,000')]).message).toContain('Write 1000 or 1 instead of 1,000.')
  })

  it('keeps stored minutes with three decimals when the exercise is untouched', () => {
    const source = item({ dose: { kind: 'duration', minutes: 1.125 } })
    expect(builtOne(exerciseDraftOf(source))).toStrictEqual(source)
  })
})
