import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import type { OwnerGoal, OwnerGoals, OwnerMeasure, OwnerTarget } from '@/server/queries/goals'

vi.mock('@/server/queries/goals', () => ({
  getEntriesLoggedSinceFor: vi.fn(),
  getGoalsFor: vi.fn(),
  getMeasureListFor: vi.fn(),
  getUnitPrefsFor: vi.fn(),
}))

import {
  getEntriesLoggedSinceFor,
  getGoalsFor,
  getMeasureListFor,
  getUnitPrefsFor,
} from '@/server/queries/goals'
import { MAX_CY_GOALS, getCyEntriesSince, getCyGoals, getCyMeasure } from './cy-goals'

const TODAY = '2027-02-15'

function target(overrides: Partial<OwnerTarget>): OwnerTarget {
  return {
    id: 't1',
    goalId: 'g1',
    measureId: 'm1',
    position: 0,
    label: 'Lose 5 kg',
    kind: 'change',
    window: 'entry',
    aggregation: 'latest',
    comparator: null,
    value: -5,
    valueHi: null,
    baseline: 82,
    startsOn: '2027-01-04',
    dueOn: '2027-04-04',
    ...overrides,
  }
}

function goal(overrides: Partial<OwnerGoal>): OwnerGoal {
  return {
    id: 'g1',
    title: 'Lighter by spring',
    startedOn: '2027-01-03',
    targetDate: null,
    archivedAt: null,
    kind: 'ongoing',
    shareLevel: 'private',
    doneEvent: null,
    targets: [target({})],
    links: [
      { seriesId: 's1', title: 'Morning run', promptMeasureId: null, promptMeasureName: null },
    ],
    ...overrides,
  }
}

function weight(values: readonly (readonly [string, number])[]): OwnerMeasure {
  return {
    id: 'm1',
    name: 'Body weight',
    dimension: 'mass',
    freeUnit: null,
    entries: values.map(([localDate, value], index) => ({
      id: `e${index}`,
      value,
      localDate,
      occurredAt: new Date(`${localDate}T12:00:00Z`),
      createdAt: new Date(`${localDate}T12:00:00Z`),
      source: 'manual',
      note: 'felt heavy after the trip',
    })),
  }
}

function owned(overrides: Partial<OwnerGoals>): OwnerGoals {
  return {
    today: TODAY,
    prefs: DEFAULT_UNIT_PREFS,
    goals: [goal({})],
    measures: [
      weight([
        ['2027-02-01', 80.6],
        ['2027-02-14', 79.4],
      ]),
    ],
    ...overrides,
  }
}

describe('getCyGoals', () => {
  beforeEach(() => vi.mocked(getGoalsFor).mockReset())

  it("reports each goal's status and targets from the status engine, in the owner's units", async () => {
    vi.mocked(getGoalsFor).mockResolvedValueOnce(owned({}))
    await expect(getCyGoals('owner', 'UTC')).resolves.toEqual({
      today: TODAY,
      goals: [
        {
          title: 'Lighter by spring',
          status: 'On track',
          progressPercent: 52,
          targetDate: null,
          targets: [
            {
              label: 'Lose 5 kg',
              status: 'On track',
              progressPercent: 52,
              progressLabel: '52% there',
              rule: 'Latest: down 5.0 kg from 82.0 kg by Apr 4, 2027',
              reading: 'Now 79.4 kg, aiming for 77.0 kg',
              measureId: 'm1',
            },
          ],
        },
      ],
      measures: [
        {
          id: 'm1',
          name: 'Body weight',
          dimension: 'mass',
          unit: 'kg',
          recent: [
            { date: '2027-02-14', amount: '79.4 kg' },
            { date: '2027-02-01', amount: '80.6 kg' },
          ],
        },
      ],
    })
  })

  it('names what a target percent means, and reads a limit under its cap as on track (#238)', async () => {
    // A running total of at most 200, paced to Apr 4: 160 so far is over the pace, under the cap.
    const cap = target({
      label: 'Weigh-ins total',
      kind: 'reach',
      comparator: 'lte',
      aggregation: 'sum',
      value: 200,
      baseline: null,
    })
    vi.mocked(getGoalsFor).mockResolvedValueOnce(owned({ goals: [goal({ targets: [cap] })] }))
    const result = await getCyGoals('owner', 'UTC')
    expect(result?.goals[0]).toMatchObject({
      status: 'On track',
      progressPercent: null,
      targets: [
        {
          label: 'Weigh-ins total',
          status: 'On track',
          progressPercent: 80,
          progressLabel: '80% used',
        },
      ],
    })
  })

  it("shows values in the owner's units and names the unit a logged value is typed in", async () => {
    vi.mocked(getGoalsFor).mockResolvedValueOnce(
      owned({ prefs: { massUnit: 'lb', distanceUnit: 'km' } }),
    )
    const result = await getCyGoals('owner', 'UTC')
    expect(result?.measures[0]).toMatchObject({
      unit: 'lb',
      recent: [
        { date: '2027-02-14', amount: '175.0 lb' },
        { date: '2027-02-01', amount: '177.7 lb' },
      ],
    })
  })

  it('a measure with no entries has an empty recent list, and a unitless one no unit', async () => {
    const pages: OwnerMeasure = {
      id: 'm2',
      name: 'Pages read',
      dimension: 'count',
      freeUnit: null,
      entries: [],
    }
    const read = target({
      id: 't2',
      measureId: 'm2',
      label: 'Read weekly',
      kind: 'above',
      window: 'week',
      aggregation: 'sum',
      value: 50,
      baseline: null,
      dueOn: null,
    })
    vi.mocked(getGoalsFor).mockResolvedValueOnce(
      owned({ goals: [goal({ targets: [read] })], measures: [pages] }),
    )
    const result = await getCyGoals('owner', 'UTC')
    expect(result?.measures).toEqual([
      { id: 'm2', name: 'Pages read', dimension: 'count', unit: null, recent: [] },
    ])
  })

  it.each([
    [1, 1],
    [3, 3],
    [4, 3],
    [7, 3],
  ])('%i entries report %i, newest first', async (count, expected) => {
    const days = Array.from(
      { length: count },
      (_, i) => `2027-02-${String(i + 1).padStart(2, '0')}`,
    )
    vi.mocked(getGoalsFor).mockResolvedValueOnce(
      owned({ measures: [weight(days.map((d, i) => [d, 80 - i] as [string, number]))] }),
    )
    const result = await getCyGoals('owner', 'UTC')
    expect(result?.measures[0]?.recent.map((e) => e.date)).toEqual(days.slice(-expected).reverse())
  })

  it('is built field by field: no user id, goal or entry id, note, link or raw entry leaves', async () => {
    vi.mocked(getGoalsFor).mockResolvedValueOnce(owned({}))
    const result = await getCyGoals('owner', 'UTC')
    expect(Object.keys(result ?? {}).sort()).toEqual(['goals', 'measures', 'today'])
    expect(Object.keys(result?.goals[0] ?? {}).sort()).toEqual([
      'progressPercent',
      'status',
      'targetDate',
      'targets',
      'title',
    ])
    expect(Object.keys(result?.goals[0]?.targets[0] ?? {}).sort()).toEqual([
      'label',
      'measureId',
      'progressLabel',
      'progressPercent',
      'reading',
      'rule',
      'status',
    ])
    expect(Object.keys(result?.measures[0] ?? {}).sort()).toEqual([
      'dimension',
      'id',
      'name',
      'recent',
      'unit',
    ])
    expect(Object.keys(result?.measures[0]?.recent[0] ?? {}).sort()).toEqual(['amount', 'date'])
    const text = JSON.stringify(result)
    expect(text).not.toContain('felt heavy')
    expect(text).not.toContain('Morning run')
    expect(text).not.toContain('userId')
  })

  it('caps the goals it reports, and reports only the measures those goals read', async () => {
    const many = Array.from({ length: MAX_CY_GOALS + 1 }, (_, i) =>
      goal({
        id: `g${i}`,
        title: `Goal ${i}`,
        targets: [target({ measureId: i === MAX_CY_GOALS ? 'm9' : 'm1' })],
      }),
    )
    const beyond: OwnerMeasure = { ...weight([]), id: 'm9', name: 'Only on the capped goal' }
    vi.mocked(getGoalsFor).mockResolvedValueOnce(
      owned({ goals: many, measures: [weight([]), beyond] }),
    )
    const result = await getCyGoals('owner', 'UTC')
    expect(result?.goals).toHaveLength(MAX_CY_GOALS)
    expect(result?.measures.map((m) => m.id)).toEqual(['m1'])
  })
})

// The propose tool's lookup: a measure id the model names is matched against
// the session user's own measures and nothing else.
describe('getCyMeasure', () => {
  const OWN_ID = '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
  const FOREIGN_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
  const OWN = { id: OWN_ID, name: 'Body weight', dimension: 'mass', freeUnit: null } as const

  beforeEach(() => {
    vi.mocked(getMeasureListFor).mockReset()
  })

  it("finds one of the caller's own measures, built field by field", async () => {
    // A row carrying more than the summary: nothing extra may leave.
    const row = { ...OWN, userId: 'u1', createdAt: new Date('2027-01-01T00:00:00Z') }
    vi.mocked(getMeasureListFor).mockResolvedValue([row])
    await expect(getCyMeasure('owner', OWN_ID)).resolves.toEqual(OWN)
    expect(getMeasureListFor).toHaveBeenCalledWith('owner')
  })

  it("is null for a measure that is not the caller's: the list holds only their own", async () => {
    vi.mocked(getMeasureListFor).mockResolvedValue([OWN])
    await expect(getCyMeasure('owner', FOREIGN_ID)).resolves.toBeNull()
  })

  it('is null when the caller has no measures', async () => {
    vi.mocked(getMeasureListFor).mockResolvedValue([])
    await expect(getCyMeasure('owner', OWN_ID)).resolves.toBeNull()
  })
})

describe('getCyEntriesSince', () => {
  const SINCE = new Date('2027-02-15T12:00:00Z')

  it('words each amount in the caller’s own units', async () => {
    const entry = { measureId: 'm1', measureName: 'Body weight', value: 80, localDate: TODAY }
    vi.mocked(getEntriesLoggedSinceFor).mockResolvedValue([
      { ...entry, dimension: 'mass', freeUnit: null },
    ])
    vi.mocked(getUnitPrefsFor).mockResolvedValue({ ...DEFAULT_UNIT_PREFS, massUnit: 'kg' })

    expect(await getCyEntriesSince('owner', SINCE)).toEqual([{ ...entry, amount: '80.0 kg' }])
    expect(getEntriesLoggedSinceFor).toHaveBeenCalledWith('owner', SINCE)
  })

  it('reads no units when nothing was logged', async () => {
    vi.mocked(getEntriesLoggedSinceFor).mockResolvedValue([])
    vi.mocked(getUnitPrefsFor).mockClear()

    expect(await getCyEntriesSince('owner', SINCE)).toEqual([])
    expect(getUnitPrefsFor).not.toHaveBeenCalled()
  })
})
