import { describe, expect, it } from 'vitest'
import {
  HORIZON_WEEKS,
  generateSeriesSeeds,
  localDayStart,
  nextGeneratedThrough,
  resolveGenerationWindow,
  ruleEditWindow,
  type GenerationSeries,
  type GenerationWindow,
} from '@/lib/series-generation'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'

const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000
const NY = 'America/New_York'

function iso(s: string): string {
  return new Date(s).toISOString()
}

function makeSeries(overrides: Partial<GenerationSeries> = {}): GenerationSeries {
  return {
    title: 'Gym',
    description: null,
    location: null,
    color: null,
    visibility: 'private',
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
    startMinutes: 600, // 10:00
    durationMin: 60,
    timeZone: null,
    until: null,
    generatedThrough: null,
    ...overrides,
  }
}

function starts(seeds: readonly { startAt: Date }[]): string[] {
  return seeds.map((s) => s.startAt.toISOString())
}

describe('constants', () => {
  it('exposes HORIZON_WEEKS', () => {
    expect(HORIZON_WEEKS).toBe(8)
  })
})

describe('resolveGenerationWindow', () => {
  it('from = now, to = now + HORIZON_WEEKS weeks', () => {
    const now = new Date('2026-01-05T12:00:00.000Z')
    const window = resolveGenerationWindow(now)
    expect(window.from.toISOString()).toBe(now.toISOString())
    expect(window.to.toISOString()).toBe(iso('2026-03-02T12:00:00.000Z'))
    expect(window.to.getTime() - window.from.getTime()).toBe(HORIZON_WEEKS * MS_PER_WEEK)
  })
})

describe('nextGeneratedThrough', () => {
  const window: GenerationWindow = {
    from: new Date('2026-01-05T00:00:00.000Z'),
    to: new Date('2026-03-02T00:00:00.000Z'),
  }

  it('returns the window end when until is null', () => {
    expect(nextGeneratedThrough(window, null).toISOString()).toBe(window.to.toISOString())
  })

  it('pins the mark at until when until is before the window end', () => {
    const until = new Date('2026-02-15T00:00:00.000Z')
    expect(nextGeneratedThrough(window, until).toISOString()).toBe(until.toISOString())
  })

  it('returns the window end when until is after the window end', () => {
    const until = new Date('2026-04-01T00:00:00.000Z')
    expect(nextGeneratedThrough(window, until).toISOString()).toBe(window.to.toISOString())
  })

  it('never moves a mark already past the window end backwards (#26)', () => {
    // A series generated ahead of the sliding window (a drag weeks out, or an
    // anchor past the horizon) keeps its mark, so a later sweep cannot
    // regenerate a deleted occurrence there.
    const previous = new Date('2026-05-01T00:00:00.000Z')
    expect(nextGeneratedThrough(window, null, previous).toISOString()).toBe(previous.toISOString())
  })

  it('advances past an earlier or missing previous mark', () => {
    const previous = new Date('2026-01-01T00:00:00.000Z')
    expect(nextGeneratedThrough(window, null, previous).toISOString()).toBe(window.to.toISOString())
    expect(nextGeneratedThrough(window, null, null).toISOString()).toBe(window.to.toISOString())
  })
})

describe('generateSeriesSeeds — seed shape', () => {
  it('copies title/description/location/color/visibility and computes endAt from durationMin', () => {
    const series = makeSeries({
      title: 'Morning Run',
      description: 'Easy 5k',
      location: 'Riverside Park',
      color: '#ff8800',
      visibility: 'public',
      locationVisible: true,
      freq: 'daily',
      startMinutes: 6 * 60, // 06:00 UTC
      durationMin: 45,
    })
    const window: GenerationWindow = {
      from: new Date('2026-01-07T00:00:00.000Z'),
      to: new Date('2026-01-08T00:00:00.000Z'),
    }
    expect(generateSeriesSeeds({ series, window })).toEqual([
      {
        title: 'Morning Run',
        description: 'Easy 5k',
        location: 'Riverside Park',
        color: '#ff8800',
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: false,
        tracked: false,
        weeklyTarget: null,
        fixed: false,
        remindMinutesBefore: null,
        details: [],
        startAt: new Date('2026-01-07T06:00:00.000Z'),
        endAt: new Date('2026-01-07T06:45:00.000Z'),
      },
    ])
  })

  it.each(['public', 'busy', 'private'] as const)(
    'copies visibility "%s" onto the seed',
    (visibility) => {
      const series = makeSeries({ freq: 'daily', visibility })
      const window: GenerationWindow = {
        from: new Date('2026-01-07T00:00:00.000Z'),
        to: new Date('2026-01-08T00:00:00.000Z'),
      }
      const [seed] = generateSeriesSeeds({ series, window })
      expect(seed?.visibility).toBe(visibility)
    },
  )
})

describe('generateSeriesSeeds — tracking fill fields', () => {
  const plan: SessionPlan = {
    routes: [
      {
        id: 'r1',
        name: 'Bodyweight',
        items: [
          {
            id: 'i1',
            name: 'Push-up',
            dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 90 },
            cues: [],
          },
        ],
      },
    ],
  }
  const details: DetailBlock[] = [{ id: 'ex1', kind: 'exercise', plan, shared: false }]
  const window: GenerationWindow = {
    from: new Date('2026-01-07T00:00:00.000Z'),
    to: new Date('2026-01-10T00:00:00.000Z'),
  }

  it('stamps tracked, weeklyTarget and details onto every seed', () => {
    const series = makeSeries({ freq: 'daily', tracked: true, weeklyTarget: 3, details })
    const seeds = generateSeriesSeeds({ series, window })
    expect(seeds).toHaveLength(3)
    for (const seed of seeds) {
      expect(seed).toMatchObject({ tracked: true, weeklyTarget: 3, details })
    }
  })

  it('stamps the untracked defaults when the series is not tracked', () => {
    const series = makeSeries({ freq: 'daily' })
    const [seed] = generateSeriesSeeds({ series, window })
    expect(seed).toMatchObject({ tracked: false, weeklyTarget: null, details: [] })
  })

  it('stamps the reminder lead time onto every seed (cybond-specs#5)', () => {
    const series = makeSeries({ freq: 'daily', remindMinutesBefore: 30 })
    const seeds = generateSeriesSeeds({ series, window })
    expect(seeds).toHaveLength(3)
    for (const seed of seeds) expect(seed.remindMinutesBefore).toBe(30)
  })
})

describe('generateSeriesSeeds — daily', () => {
  it('generates every day in the window', () => {
    const series = makeSeries({ freq: 'daily', startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'),
      to: new Date('2026-01-08T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-01-05T10:00:00.000Z'),
      iso('2026-01-06T10:00:00.000Z'),
      iso('2026-01-07T10:00:00.000Z'),
    ])
  })

  it('excludes a same-day slot earlier than window.from (from inclusive)', () => {
    const series = makeSeries({ freq: 'daily', startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T12:00:00.000Z'), // noon — the 10:00 slot is behind it
      to: new Date('2026-01-07T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-01-06T10:00:00.000Z'),
    ])
  })

  it('excludes a slot landing exactly at window.to (to exclusive)', () => {
    const series = makeSeries({ freq: 'daily', startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'),
      to: new Date('2026-01-08T10:00:00.000Z'), // exactly the Jan 8 10:00 slot
    }
    const result = starts(generateSeriesSeeds({ series, window }))
    expect(result).toEqual([
      iso('2026-01-05T10:00:00.000Z'),
      iso('2026-01-06T10:00:00.000Z'),
      iso('2026-01-07T10:00:00.000Z'),
    ])
    expect(result).not.toContain(iso('2026-01-08T10:00:00.000Z'))
  })
})

describe('generateSeriesSeeds — weekly', () => {
  it('respects the weekday set including Sunday and Saturday', () => {
    // Sun (0) + Sat (6). Jan 1 2026 is Thursday, so Jan 4 is Sunday.
    const series = makeSeries({ freq: 'weekly', weekdays: [0, 6], startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2026-01-04T00:00:00.000Z'), // Sunday
      to: new Date('2026-01-18T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-01-04T10:00:00.000Z'), // Sun
      iso('2026-01-10T10:00:00.000Z'), // Sat
      iso('2026-01-11T10:00:00.000Z'), // Sun
      iso('2026-01-17T10:00:00.000Z'), // Sat
    ])
  })
})

describe('generateSeriesSeeds — monthly day-of-month', () => {
  it('clamps day 31 to the last day of short months (Feb 28, Apr 30)', () => {
    const series = makeSeries({ freq: 'monthly', dayOfMonth: 31, startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2026-01-15T00:00:00.000Z'),
      to: new Date('2026-05-05T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-01-31T10:00:00.000Z'),
      iso('2026-02-28T10:00:00.000Z'), // clamped from 31
      iso('2026-03-31T10:00:00.000Z'),
      iso('2026-04-30T10:00:00.000Z'), // clamped from 31
    ])
  })
})

describe('generateSeriesSeeds — monthly nth weekday', () => {
  it('places the 3rd Thursday correctly across two months', () => {
    // Thursday = 4. Feb 2026 1st = Sunday → 3rd Thu = Feb 19; Mar 2026 → Mar 19.
    const series = makeSeries({
      freq: 'monthly',
      nthOrdinal: 3,
      nthWeekday: 4,
      startMinutes: 600,
    })
    const window: GenerationWindow = {
      from: new Date('2026-02-01T00:00:00.000Z'),
      to: new Date('2026-04-01T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-02-19T10:00:00.000Z'),
      iso('2026-03-19T10:00:00.000Z'),
    ])
  })

  it('the 4th weekday differs from the last in a 5-occurrence month', () => {
    // Jan 2026 Fridays: 2, 9, 16, 23, 30 — 4th Friday = Jan 23 (≠ last, Jan 30).
    const series = makeSeries({
      freq: 'monthly',
      nthOrdinal: 4,
      nthWeekday: 5, // Friday
      startMinutes: 600,
    })
    const window: GenerationWindow = {
      from: new Date('2026-01-01T00:00:00.000Z'),
      to: new Date('2026-02-01T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-01-23T10:00:00.000Z'),
    ])
  })

  it('places the last weekday correctly in a 5-Friday month and a 4-Friday month', () => {
    // -1 = last. Jan 2026 has 5 Fridays (last = Jan 30); Feb 2026 has 4 (last = Feb 27).
    const series = makeSeries({
      freq: 'monthly',
      nthOrdinal: -1,
      nthWeekday: 5, // Friday
      startMinutes: 600,
    })
    const window: GenerationWindow = {
      from: new Date('2026-01-01T00:00:00.000Z'),
      to: new Date('2026-03-01T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-01-30T10:00:00.000Z'),
      iso('2026-02-27T10:00:00.000Z'),
    ])
  })
})

describe('generateSeriesSeeds — yearly', () => {
  it('Feb 29 rule clamps to Feb 28 in a non-leap year', () => {
    const series = makeSeries({ freq: 'yearly', month: 2, dayOfMonth: 29, startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2026-02-01T00:00:00.000Z'),
      to: new Date('2026-03-01T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-02-28T10:00:00.000Z'),
    ])
  })

  it('Feb 29 rule keeps Feb 29 in a leap year', () => {
    const series = makeSeries({ freq: 'yearly', month: 2, dayOfMonth: 29, startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2028-02-01T00:00:00.000Z'),
      to: new Date('2028-03-01T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2028-02-29T10:00:00.000Z'),
    ])
  })
})

describe('generateSeriesSeeds — until boundary', () => {
  it('includes a slot exactly at until and excludes the next (until inclusive)', () => {
    const series = makeSeries({
      freq: 'daily',
      startMinutes: 600,
      until: new Date('2026-01-08T10:00:00.000Z'), // exactly the Jan 8 slot
    })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'),
      to: new Date('2026-01-12T00:00:00.000Z'),
    }
    const result = starts(generateSeriesSeeds({ series, window }))
    expect(result).toEqual([
      iso('2026-01-05T10:00:00.000Z'),
      iso('2026-01-06T10:00:00.000Z'),
      iso('2026-01-07T10:00:00.000Z'),
      iso('2026-01-08T10:00:00.000Z'),
    ])
    expect(result).not.toContain(iso('2026-01-09T10:00:00.000Z'))
  })

  it('returns no seeds when the window is entirely after until', () => {
    const series = makeSeries({
      freq: 'daily',
      startMinutes: 600,
      until: new Date('2026-01-01T00:00:00.000Z'),
    })
    const window: GenerationWindow = {
      from: new Date('2026-02-01T00:00:00.000Z'),
      to: new Date('2026-03-01T00:00:00.000Z'),
    }
    expect(generateSeriesSeeds({ series, window })).toEqual([])
  })
})

describe('generateSeriesSeeds — generatedThrough high-water mark', () => {
  it('includes only slots strictly after generatedThrough', () => {
    const series = makeSeries({
      freq: 'daily',
      startMinutes: 600,
      generatedThrough: new Date('2026-01-06T10:00:00.000Z'), // exactly the Jan 6 slot
    })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'),
      to: new Date('2026-01-09T00:00:00.000Z'),
    }
    // Jan 5 (< mark) and Jan 6 (== mark, strict) excluded; Jan 7, 8 kept.
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-01-07T10:00:00.000Z'),
      iso('2026-01-08T10:00:00.000Z'),
    ])
  })
})

describe('generateSeriesSeeds — dedupe (existingStartAtMs)', () => {
  it('skips only slots whose startAt is already present, keeping the rest', () => {
    const series = makeSeries({ freq: 'daily', startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'),
      to: new Date('2026-01-09T00:00:00.000Z'),
    }
    const existingStartAtMs = new Set([
      new Date('2026-01-06T10:00:00.000Z').getTime(),
      new Date('2026-01-08T10:00:00.000Z').getTime(),
    ])
    expect(starts(generateSeriesSeeds({ series, window, existingStartAtMs }))).toEqual([
      iso('2026-01-05T10:00:00.000Z'),
      iso('2026-01-07T10:00:00.000Z'),
    ])
  })
})

describe('generateSeriesSeeds — kept fixed occurrences (keptStartAts, #285)', () => {
  const window: GenerationWindow = {
    from: new Date('2026-01-05T00:00:00.000Z'),
    to: new Date('2026-01-09T00:00:00.000Z'),
  }

  it('skips a slot on a local day that already holds a kept occurrence, at any time of day', () => {
    // The rule moved from 09:00 to 10:00; the occurrence kept on Jan 6 is still at 09:00.
    const series = makeSeries({ freq: 'daily', startMinutes: 600 })
    const keptStartAts = [new Date('2026-01-06T09:00:00.000Z')]
    expect(starts(generateSeriesSeeds({ series, window, keptStartAts }))).toEqual([
      iso('2026-01-05T10:00:00.000Z'),
      iso('2026-01-07T10:00:00.000Z'),
      iso('2026-01-08T10:00:00.000Z'),
    ])
  })

  it('reads the day in the series’ own time zone', () => {
    // 03:00 UTC on Jan 7 is 22:00 on Jan 6 in New York: Jan 6 is the day held.
    const series = makeSeries({ freq: 'daily', startMinutes: 600, timeZone: NY })
    const keptStartAts = [new Date('2026-01-07T03:00:00.000Z')]
    expect(starts(generateSeriesSeeds({ series, window, keptStartAts }))).toEqual([
      iso('2026-01-05T15:00:00.000Z'),
      iso('2026-01-07T15:00:00.000Z'),
      iso('2026-01-08T15:00:00.000Z'),
    ])
  })

  it('skips nothing when no occurrence was kept', () => {
    const series = makeSeries({ freq: 'daily', startMinutes: 600 })
    expect(generateSeriesSeeds({ series, window, keptStartAts: [] })).toHaveLength(4)
  })
})

// #291 case 3. An all-day event stores the BROWSER's local 00:00–23:59 as
// instants, so its start is not a day boundary in the series' zone when the
// two zones differ: the start's local day there can be the day before the one
// the person sees it on. An all-day kept occurrence holds its own span instead.
describe('generateSeriesSeeds — kept all-day occurrences (keptAllDaySpans, #291)', () => {
  it('a viewer in another zone: the slot inside the all-day span is the one skipped', () => {
    // A New York series, daily at 08:00 (13:00 UTC), seen from Tokyo (UTC+9) at
    // 22:00 each day. The person made Tokyo's Jan 7 occurrence all-day and fixed:
    // Tokyo 00:00–23:59 on the 7th is 15:00 UTC on the 6th to 14:59 UTC on the 7th.
    const series = makeSeries({ freq: 'daily', startMinutes: 8 * 60, timeZone: NY })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T05:00:00.000Z'),
      to: new Date('2026-01-09T05:00:00.000Z'),
    }
    const keptAllDaySpans = [
      {
        startAt: new Date('2026-01-06T15:00:00.000Z'),
        endAt: new Date('2026-01-07T14:59:00.000Z'),
      },
    ]
    // 13:00 UTC on the 7th is 22:00 on Tokyo's Jan 7, the kept day: skipped.
    // 13:00 UTC on the 6th is Tokyo's Jan 6, though the span starts on New York's Jan 6.
    expect(starts(generateSeriesSeeds({ series, window, keptAllDaySpans }))).toEqual([
      iso('2026-01-05T13:00:00.000Z'),
      iso('2026-01-06T13:00:00.000Z'),
      iso('2026-01-08T13:00:00.000Z'),
    ])
  })

  it('the span is inclusive at both ends', () => {
    const series = makeSeries({ freq: 'daily', startMinutes: 0 })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'),
      to: new Date('2026-01-08T00:00:00.000Z'),
    }
    const keptAllDaySpans = [
      {
        startAt: new Date('2026-01-06T00:00:00.000Z'),
        endAt: new Date('2026-01-07T00:00:00.000Z'),
      },
    ]
    expect(starts(generateSeriesSeeds({ series, window, keptAllDaySpans }))).toEqual([
      iso('2026-01-05T00:00:00.000Z'),
    ])
  })

  it('the 25-hour fall-back day is held to its last minute', () => {
    // New York, Nov 1 2026: 00:00 EDT is 04:00 UTC, 23:59 EST is 04:59 UTC on the 2nd.
    const series = makeSeries({ freq: 'daily', startMinutes: 23 * 60 + 30, timeZone: NY })
    const window: GenerationWindow = {
      from: new Date('2026-10-31T04:00:00.000Z'),
      to: new Date('2026-11-03T05:00:00.000Z'),
    }
    const keptAllDaySpans = [
      {
        startAt: new Date('2026-11-01T04:00:00.000Z'),
        endAt: new Date('2026-11-02T04:59:00.000Z'),
      },
    ]
    expect(starts(generateSeriesSeeds({ series, window, keptAllDaySpans }))).toEqual([
      iso('2026-11-01T03:30:00.000Z'), // Oct 31, 23:30 EDT
      iso('2026-11-03T04:30:00.000Z'), // Nov 2, 23:30 EST
    ])
  })

  it('the 23-hour spring-forward day holds only itself', () => {
    // New York, Mar 8 2026: 00:00 EST is 05:00 UTC, 23:59 EDT is 03:59 UTC on the 9th.
    const series = makeSeries({ freq: 'daily', startMinutes: 23 * 60 + 30, timeZone: NY })
    const window: GenerationWindow = {
      from: new Date('2026-03-07T05:00:00.000Z'),
      to: new Date('2026-03-10T04:00:00.000Z'),
    }
    const keptAllDaySpans = [
      {
        startAt: new Date('2026-03-08T05:00:00.000Z'),
        endAt: new Date('2026-03-09T03:59:00.000Z'),
      },
    ]
    expect(starts(generateSeriesSeeds({ series, window, keptAllDaySpans }))).toEqual([
      iso('2026-03-08T04:30:00.000Z'), // Mar 7, 23:30 EST
      iso('2026-03-10T03:30:00.000Z'), // Mar 9, 23:30 EDT
    ])
  })
})

// #291: the local-day rule for a TIMED kept occurrence on the two DST nights.
describe('generateSeriesSeeds — kept occurrences on a DST night (keptStartAts)', () => {
  const series = makeSeries({ freq: 'daily', startMinutes: 600, timeZone: NY })

  it('spring forward: a start either side of the missing hour holds Mar 8', () => {
    const window: GenerationWindow = {
      from: new Date('2026-03-07T05:00:00.000Z'),
      to: new Date('2026-03-10T04:00:00.000Z'),
    }
    const expected = [
      iso('2026-03-07T15:00:00.000Z'), // EST
      iso('2026-03-09T14:00:00.000Z'), // EDT
    ]
    // 01:30 EST, before the clocks move.
    const before = [new Date('2026-03-08T06:30:00.000Z')]
    expect(starts(generateSeriesSeeds({ series, window, keptStartAts: before }))).toEqual(expected)
    // 03:30 EDT, after.
    const after = [new Date('2026-03-08T07:30:00.000Z')]
    expect(starts(generateSeriesSeeds({ series, window, keptStartAts: after }))).toEqual(expected)
  })

  it('spring forward: 23:30 the evening before holds Mar 7, not Mar 8', () => {
    const window: GenerationWindow = {
      from: new Date('2026-03-07T05:00:00.000Z'),
      to: new Date('2026-03-10T04:00:00.000Z'),
    }
    const keptStartAts = [new Date('2026-03-08T04:30:00.000Z')]
    expect(starts(generateSeriesSeeds({ series, window, keptStartAts }))).toEqual([
      iso('2026-03-08T14:00:00.000Z'),
      iso('2026-03-09T14:00:00.000Z'),
    ])
  })

  it('fall back: both 01:30s, and 23:30 in the 25th hour, hold Nov 1', () => {
    const window: GenerationWindow = {
      from: new Date('2026-10-31T04:00:00.000Z'),
      to: new Date('2026-11-03T05:00:00.000Z'),
    }
    const expected = [
      iso('2026-10-31T14:00:00.000Z'), // EDT
      iso('2026-11-02T15:00:00.000Z'), // EST
    ]
    const kept = [
      new Date('2026-11-01T05:30:00.000Z'), // the first 01:30 (EDT)
      new Date('2026-11-01T06:30:00.000Z'), // the second 01:30 (EST)
      // 23:30 EST: more than 24 hours after the day's midnight, still Nov 1.
      new Date('2026-11-02T04:30:00.000Z'),
    ]
    for (const startAt of kept) {
      expect(starts(generateSeriesSeeds({ series, window, keptStartAts: [startAt] }))).toEqual(
        expected,
      )
    }
  })
})

describe('localDayStart', () => {
  it('is midnight of the instant’s day in the named zone', () => {
    // 03:30 UTC on Jan 6 is still Jan 5 in New York (EST, UTC-5).
    expect(localDayStart(NY, new Date('2026-01-06T03:30:00.000Z')).toISOString()).toBe(
      '2026-01-05T05:00:00.000Z',
    )
  })

  it('reads a series with no zone as UTC', () => {
    expect(localDayStart(null, new Date('2026-01-06T03:30:00.000Z')).toISOString()).toBe(
      '2026-01-06T00:00:00.000Z',
    )
  })
})

// #291 case 2. A pin, not a target: `events` records no original slot for an
// occurrence, so a kept one the person moved to another day holds the day it
// sits on now and frees the day it came from. Changing this needs a data-model
// decision (a stored original slot); until then this test documents the gap.
describe('generateSeriesSeeds — CURRENT BEHAVIOUR, pending a data-model decision (#291)', () => {
  it('a kept occurrence moved to another day leaves its own day open: two that week', () => {
    // Weekly on Monday. The person fixed Monday the 12th and moved it to
    // Wednesday the 14th; then the rule moved from 09:00 to 10:00.
    const series = makeSeries({ freq: 'weekly', weekdays: [1], startMinutes: 600 })
    const window: GenerationWindow = {
      from: new Date('2026-01-11T00:00:00.000Z'), // Sunday
      to: new Date('2026-01-18T00:00:00.000Z'),
    }
    const keptStartAts = [new Date('2026-01-14T09:00:00.000Z')]

    // Monday the 12th is generated again, beside the kept Wednesday occurrence.
    expect(starts(generateSeriesSeeds({ series, window, keptStartAts }))).toEqual([
      iso('2026-01-12T10:00:00.000Z'),
    ])
  })
})

describe('generateSeriesSeeds — DST (America/New_York)', () => {
  it('keeps wall-clock startMinutes across the spring-forward boundary', () => {
    // Spring forward: 2026-03-08 02:00 local. Daily 05:00 local.
    const series = makeSeries({ freq: 'daily', timeZone: NY, startMinutes: 5 * 60 })
    const window: GenerationWindow = {
      from: new Date('2026-03-06T00:00:00.000Z'),
      to: new Date('2026-03-10T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-03-06T10:00:00.000Z'), // EST (-5): 05:00 local
      iso('2026-03-07T10:00:00.000Z'), // EST (-5)
      iso('2026-03-08T09:00:00.000Z'), // EDT (-4): still 05:00 local
      iso('2026-03-09T09:00:00.000Z'), // EDT (-4)
    ])
  })

  it('keeps wall-clock startMinutes across the fall-back boundary', () => {
    // Fall back: 2026-11-01 02:00 local. Daily 05:00 local.
    const series = makeSeries({ freq: 'daily', timeZone: NY, startMinutes: 5 * 60 })
    const window: GenerationWindow = {
      from: new Date('2026-10-30T00:00:00.000Z'),
      to: new Date('2026-11-03T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-10-30T09:00:00.000Z'), // EDT (-4): 05:00 local
      iso('2026-10-31T09:00:00.000Z'), // EDT (-4)
      iso('2026-11-01T10:00:00.000Z'), // EST (-5): still 05:00 local
      iso('2026-11-02T10:00:00.000Z'), // EST (-5)
    ])
  })
})

// #202: a rule edit regenerates from now, but never before the series' first
// day (its stored start), and a series starting past the horizon keeps rows.
describe('ruleEditWindow', () => {
  // Thursday 2027-01-07, 12:00 New York.
  const now = new Date('2027-01-07T17:00:00.000Z')

  // A Shift drag over Mon–Wed 2027-01-18..20 at 09:00 New York (createDaySeries),
  // as updateSeries sees it after a rule edit: mark reset to now.
  function editedDaySeries(overrides: Partial<GenerationSeries> = {}): GenerationSeries {
    return makeSeries({
      freq: 'weekly',
      weekdays: [1, 2, 3],
      timeZone: NY,
      startMinutes: 9 * 60,
      until: new Date('2027-01-21T04:59:59.999Z'), // Wed 23:59:59.999 EST
      generatedThrough: now,
      ...overrides,
    })
  }
  const DAY_START = new Date('2027-01-18T14:00:00.000Z') // Mon 09:00 EST

  function seedsAfterEdit(series: GenerationSeries, startsAt: Date | null): string[] {
    const window = ruleEditWindow(now, { startsAt, timeZone: series.timeZone })
    return starts(generateSeriesSeeds({ series, window }))
  }

  it('null start: the plain sliding window from now (unchanged behaviour)', () => {
    expect(ruleEditWindow(now, { startsAt: null, timeZone: NY })).toEqual(
      resolveGenerationWindow(now),
    )
  })

  it('a start already behind now: the plain sliding window from now', () => {
    const startsAt = new Date('2026-12-01T14:00:00.000Z')
    expect(ruleEditWindow(now, { startsAt, timeZone: NY })).toEqual(resolveGenerationWindow(now))
  })

  it('a time edit of a day series adds no days before the dragged span', () => {
    const series = editedDaySeries({ startMinutes: 10 * 60 })
    // Without a stored start the window from now also fills the week before.
    expect(starts(generateSeriesSeeds({ series, window: resolveGenerationWindow(now) }))).toEqual(
      expect.arrayContaining([iso('2027-01-11T15:00:00.000Z')]),
    )
    expect(seedsAfterEdit(series, DAY_START)).toEqual([
      iso('2027-01-18T15:00:00.000Z'),
      iso('2027-01-19T15:00:00.000Z'),
      iso('2027-01-20T15:00:00.000Z'),
    ])
  })

  it('an earlier-time edit keeps the first day (the floor is the local day, not the instant)', () => {
    const series = editedDaySeries({ startMinutes: 8 * 60 })
    expect(seedsAfterEdit(series, DAY_START)).toEqual([
      iso('2027-01-18T13:00:00.000Z'),
      iso('2027-01-19T13:00:00.000Z'),
      iso('2027-01-20T13:00:00.000Z'),
    ])
  })

  it('a series starting past the 8-week horizon keeps its rows', () => {
    // Mon–Wed 2027-04-12..14 at 09:00 New York (EDT), 13+ weeks after now.
    const startsAt = new Date('2027-04-12T13:00:00.000Z')
    const series = editedDaySeries({
      startMinutes: 10 * 60,
      until: new Date('2027-04-15T03:59:59.999Z'),
    })
    // The window from now never reaches the dragged days (and fills the weeks
    // before them instead).
    const fromNow = starts(generateSeriesSeeds({ series, window: resolveGenerationWindow(now) }))
    expect(fromNow).not.toContain(iso('2027-04-12T14:00:00.000Z'))
    expect(fromNow).toContain(iso('2027-01-11T15:00:00.000Z'))
    const window = ruleEditWindow(now, { startsAt, timeZone: NY })
    expect(window.from.toISOString()).toBe(iso('2027-04-12T04:00:00.000Z'))
    expect(window.to.getTime() - window.from.getTime()).toBe(HORIZON_WEEKS * MS_PER_WEEK)
    expect(seedsAfterEdit(series, startsAt)).toEqual([
      iso('2027-04-12T14:00:00.000Z'),
      iso('2027-04-13T14:00:00.000Z'),
      iso('2027-04-14T14:00:00.000Z'),
    ])
  })

  it('an end-dated series that started before now regenerates exactly as before', () => {
    const series = makeSeries({
      freq: 'weekly',
      weekdays: [1, 3, 5],
      timeZone: NY,
      until: new Date('2027-02-01T04:59:59.999Z'),
      generatedThrough: now,
    })
    const startsAt = new Date('2026-12-07T15:00:00.000Z')
    expect(seedsAfterEdit(series, startsAt)).toEqual(
      starts(generateSeriesSeeds({ series, window: resolveGenerationWindow(now) })),
    )
    expect(seedsAfterEdit(series, startsAt)[0]).toBe(iso('2027-01-08T15:00:00.000Z'))
  })

  it("floors at the start's day in the series' zone, not the UTC day", () => {
    // Mon 2027-01-18 23:30 New York is already Tuesday in UTC.
    const startsAt = new Date('2027-01-19T04:30:00.000Z')
    expect(ruleEditWindow(now, { startsAt, timeZone: NY }).from.toISOString()).toBe(
      iso('2027-01-18T05:00:00.000Z'),
    )
    expect(ruleEditWindow(now, { startsAt, timeZone: null }).from.toISOString()).toBe(
      iso('2027-01-19T00:00:00.000Z'),
    )
  })

  it('a day series spanning the spring-forward change keeps every dragged day', () => {
    // Shift drag Sat 2027-03-13 → Mon 2027-03-15 at 09:00 New York; clocks
    // spring forward on Sunday 2027-03-14. Edited to 08:00.
    const dstNow = new Date('2027-03-04T17:00:00.000Z')
    const series = makeSeries({
      freq: 'weekly',
      weekdays: [6, 0, 1],
      timeZone: NY,
      startMinutes: 8 * 60,
      until: new Date('2027-03-16T03:59:59.999Z'), // Mon 23:59:59.999 EDT
      generatedThrough: dstNow,
    })
    const startsAt = new Date('2027-03-13T14:00:00.000Z') // Sat 09:00 EST
    const window = ruleEditWindow(dstNow, { startsAt, timeZone: NY })
    expect(window.from.toISOString()).toBe(iso('2027-03-13T05:00:00.000Z'))
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2027-03-13T13:00:00.000Z'), // EST (-5): 08:00 local
      iso('2027-03-14T12:00:00.000Z'), // EDT (-4)
      iso('2027-03-15T12:00:00.000Z'), // EDT (-4)
    ])
  })
})

describe('rule-edit mark floor keeps a midnight first slot', () => {
  it('generates the 00:00 first day when the mark is the floor minus 1 ms', () => {
    const now = new Date('2026-01-01T17:00:00.000Z')
    const startsAt = new Date('2026-01-05T05:00:00.000Z') // Mon 00:00 New York
    const timeZone = 'America/New_York'
    const window = ruleEditWindow(now, { startsAt, timeZone })
    const series = makeSeries({
      freq: 'weekly',
      weekdays: [1],
      startMinutes: 0,
      timeZone,
      generatedThrough: new Date(window.from.getTime() - 1),
    })
    const seeds = generateSeriesSeeds({ series, window })
    expect(seeds[0]!.startAt.toISOString()).toBe('2026-01-05T05:00:00.000Z')
  })
})
