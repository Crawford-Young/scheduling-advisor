import { describe, expect, it } from 'vitest'
import {
  generateSeriesSeeds,
  type GenerationSeries,
  type GenerationWindow,
} from '@/lib/series-generation'

// cybond-specs#8: location/description visibility (and each block's `shared`,
// which rides inside `details`) are FILL fields — stamped on every seed.

const WINDOW: GenerationWindow = {
  from: new Date('2026-01-07T00:00:00.000Z'),
  to: new Date('2026-01-10T00:00:00.000Z'),
}

function makeSeries(overrides: Record<string, unknown> = {}): GenerationSeries {
  return {
    title: 'Gym',
    description: 'Legs',
    location: 'Home',
    color: null,
    visibility: 'friends',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    remindMinutesBefore: null,
    details: [],
    freq: 'daily',
    weekdays: null,
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 600,
    durationMin: 60,
    timeZone: null,
    until: null,
    generatedThrough: null,
    slots: [],
    dayVariants: [],
    ...overrides,
  } as GenerationSeries
}

describe('generateSeriesSeeds — sharing fill fields', () => {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])('stamps locationVisible=%s descriptionVisible=%s on every seed', (loc, desc) => {
    const seeds = generateSeriesSeeds({
      series: makeSeries({ locationVisible: loc, descriptionVisible: desc }),
      window: WINDOW,
    })
    expect(seeds.length).toBeGreaterThan(1)
    for (const seed of seeds) {
      expect(seed).toMatchObject({ locationVisible: loc, descriptionVisible: desc })
    }
  })

  it('carries each block shared flag through details untouched', () => {
    const details = [
      { id: 'n1', kind: 'note', text: 'a', shared: true },
      { id: 'n2', kind: 'note', text: 'b', shared: false },
    ]
    const seeds = generateSeriesSeeds({ series: makeSeries({ details }), window: WINDOW })
    for (const seed of seeds) expect(seed.details).toEqual(details)
  })
})

// cybond-specs#9: `fixed` is a FILL field — stamped on every seed.
describe('generateSeriesSeeds — fixed fill field', () => {
  it.each([true, false])('stamps fixed=%s on every seed', (fixed) => {
    const seeds = generateSeriesSeeds({ series: makeSeries({ fixed }), window: WINDOW })
    expect(seeds.length).toBeGreaterThan(1)
    for (const seed of seeds) expect(seed).toMatchObject({ fixed })
  })
})
