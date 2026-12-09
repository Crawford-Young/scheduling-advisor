import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import type { OwnerGoal, OwnerGoals, OwnerMeasure, OwnerTarget } from '@/server/queries/goals'

vi.mock('@/server/queries/goals', () => ({ getGoals: vi.fn() }))

import { getGoals } from '@/server/queries/goals'
import { MAX_CY_GOALS, getCyGoals } from './cy-goals'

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
    doneEvent: null,
    targets: [target({})],
    links: [{ seriesId: 's1', title: 'Morning run', promptMeasureId: null }],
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
  beforeEach(() => vi.mocked(getGoals).mockReset())

  it('is null when signed out: the session-bound read found no caller', async () => {
    vi.mocked(getGoals).mockResolvedValueOnce(null)
    await expect(getCyGoals()).resolves.toBeNull()
  })

  it("reports each goal's status and targets from the status engine, in the owner's units", async () => {
    vi.mocked(getGoals).mockResolvedValueOnce(owned({}))
    await expect(getCyGoals()).resolves.toEqual({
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
          latest: { date: '2027-02-14', amount: '79.4 kg' },
        },
      ],
    })
  })

  it("shows values in the owner's units and names the unit a logged value is typed in", async () => {
    vi.mocked(getGoals).mockResolvedValueOnce(
      owned({ prefs: { massUnit: 'lb', distanceUnit: 'km' } }),
    )
    const result = await getCyGoals()
    expect(result?.measures[0]).toMatchObject({
      unit: 'lb',
      latest: { date: '2027-02-14', amount: '175.0 lb' },
    })
  })

  it('a measure with no entries has no latest, and a unitless one no unit', async () => {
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
    vi.mocked(getGoals).mockResolvedValueOnce(
      owned({ goals: [goal({ targets: [read] })], measures: [pages] }),
    )
    const result = await getCyGoals()
    expect(result?.measures).toEqual([
      { id: 'm2', name: 'Pages read', dimension: 'count', unit: null, latest: null },
    ])
  })

  it('is built field by field: no user id, goal or entry id, note, link or raw entry leaves', async () => {
    vi.mocked(getGoals).mockResolvedValueOnce(owned({}))
    const result = await getCyGoals()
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
      'progressPercent',
      'reading',
      'rule',
      'status',
    ])
    expect(Object.keys(result?.measures[0] ?? {}).sort()).toEqual([
      'dimension',
      'id',
      'latest',
      'name',
      'unit',
    ])
    expect(Object.keys(result?.measures[0]?.latest ?? {}).sort()).toEqual(['amount', 'date'])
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
    vi.mocked(getGoals).mockResolvedValueOnce(
      owned({ goals: many, measures: [weight([]), beyond] }),
    )
    const result = await getCyGoals()
    expect(result?.goals).toHaveLength(MAX_CY_GOALS)
    expect(result?.measures.map((m) => m.id)).toEqual(['m1'])
  })
})
