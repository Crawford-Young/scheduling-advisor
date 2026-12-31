import { describe, expect, it, vi } from 'vitest'
import {
  createWindow,
  stampBegun,
  HORIZON_WEEKS,
  generateSeriesSeeds,
  localDayKeys,
  localDayStart,
  nextGeneratedThrough,
  onStoredSlot,
  plansDayOf,
  resolveGenerationWindow,
  ruleEditWindow,
  wallClockToUtc,
  zoneOffsets,
  zonedWallClock,
  type GenerationSeries,
  type GenerationWindow,
} from '@/lib/series-generation'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'

const MS_PER_DAY = 24 * 60 * 60 * 1000
const MS_PER_WEEK = 7 * MS_PER_DAY
const NY = 'America/New_York'
const SANTIAGO = 'America/Santiago'
const BERLIN = 'Europe/Berlin'
const APIA = 'Pacific/Apia'
// Both spring forward at Saturday 23:00 (UTC-2) straight to Sunday 00:00
// (UTC-1), so the gap ends the local day (2026-03-29 01:00Z).
const NUUK = 'America/Nuuk'
const SCORESBYSUND = 'America/Scoresbysund'
const LORD_HOWE = 'Australia/Lord_Howe'
const TROLL = 'Antarctica/Troll'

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
    slots: [],
    dayVariants: [],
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
  it('makes nothing in a window whose end is no date', () => {
    const asked = 10
    class CountedDays extends Set<string> {
      private days = 0
      override has(): boolean {
        this.days += 1
        if (this.days > asked) throw new Error('walked past the window')
        return false
      }
    }
    const window = { from: new Date('2026-01-05T00:00:00.000Z'), to: new Date(NaN) }

    expect(
      generateSeriesSeeds({ series: makeSeries(), window, skipLocalDays: new CountedDays() }),
    ).toEqual([])
  })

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
        seriesSlot: 0,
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

// #518: a rule edit on an imported series skips Google's days, not its instants.
describe('localDayKeys', () => {
  it('keys each instant by its local calendar day in the zone, UTC when none', () => {
    // 03:00 UTC on Jan 7 is 22:00 on Jan 6 in New York.
    const instant = Date.parse('2026-01-07T03:00:00.000Z')
    expect(localDayKeys(NY, [instant])).toEqual(
      localDayKeys(null, [Date.parse('2026-01-06T12:00:00.000Z')]),
    )
    expect(localDayKeys(null, [instant])).not.toEqual(localDayKeys(NY, [instant]))
  })

  it('keys two instants on one local day once', () => {
    const day = [Date.parse('2026-01-06T09:00:00.000Z'), Date.parse('2026-01-06T23:59:00.000Z')]
    expect(localDayKeys(null, day).size).toBe(1)
  })

  it('keys the spring-forward slot of a skipped time on its own day', () => {
    // A 02:30 rule's slot on Mar 8 stands at the gap's end, 03:00 EDT.
    expect(localDayKeys(NY, [Date.parse('2026-03-08T07:00:00.000Z')])).toEqual(
      localDayKeys(NY, [Date.parse('2026-03-08T15:00:00.000Z')]),
    )
  })
})

describe('generateSeriesSeeds — skipped local days (skipLocalDays, #518)', () => {
  const window: GenerationWindow = {
    from: new Date('2026-01-05T00:00:00.000Z'),
    to: new Date('2026-01-09T00:00:00.000Z'),
  }

  it('skips a slot on a skipped local day, at any time of day', () => {
    // Google skips Jan 6 at 09:00; the rule now stands at 10:00.
    const series = makeSeries({ freq: 'daily', startMinutes: 600 })
    const skipLocalDays = localDayKeys(null, [Date.parse('2026-01-06T09:00:00.000Z')])
    expect(starts(generateSeriesSeeds({ series, window, skipLocalDays }))).toEqual([
      iso('2026-01-05T10:00:00.000Z'),
      iso('2026-01-07T10:00:00.000Z'),
      iso('2026-01-08T10:00:00.000Z'),
    ])
  })

  it('matches the key against the slot’s local day in the series’ own zone', () => {
    // Jan 6 in New York, keyed there; the series has moved to Tokyo, where
    // its Jan 6 slot is 10:00 JST (01:00 UTC).
    const series = makeSeries({ freq: 'daily', startMinutes: 600, timeZone: 'Asia/Tokyo' })
    const skipLocalDays = localDayKeys(NY, [Date.parse('2026-01-07T03:00:00.000Z')])
    expect(starts(generateSeriesSeeds({ series, window, skipLocalDays }))).toEqual([
      iso('2026-01-05T01:00:00.000Z'),
      iso('2026-01-07T01:00:00.000Z'),
      iso('2026-01-08T01:00:00.000Z'),
    ])
  })

  it('skips nothing with no skipped day', () => {
    const series = makeSeries({ freq: 'daily', startMinutes: 600 })
    expect(generateSeriesSeeds({ series, window, skipLocalDays: new Set() })).toHaveLength(4)
  })
})

describe('zoneOffsets', () => {
  const HOUR = 3600
  /** The offsets of `zone` in 2027, each as "from: hours". */
  function year(zone: string): string[] {
    const { from, seconds } = zoneOffsets(zone, Date.UTC(2027, 0, 1), Date.UTC(2028, 0, 1))
    expect(seconds).toHaveLength(from.length)
    return from.map((at, i) => `${new Date(at).toISOString()}: ${seconds[i]! / HOUR}`)
  }

  it.each([
    [
      NY,
      [
        '2027-01-01T00:00:00.000Z: -5',
        '2027-03-14T07:00:00.000Z: -4',
        '2027-11-07T06:00:00.000Z: -5',
      ],
    ],
    [
      'Pacific/Auckland',
      [
        '2027-01-01T00:00:00.000Z: 13',
        '2027-04-03T14:00:00.000Z: 12',
        '2027-09-25T14:00:00.000Z: 13',
      ],
    ],
    [
      LORD_HOWE,
      [
        '2027-01-01T00:00:00.000Z: 11',
        '2027-04-03T15:00:00.000Z: 10.5',
        '2027-10-02T15:30:00.000Z: 11',
      ],
    ],
    ['Asia/Kathmandu', ['2027-01-01T00:00:00.000Z: 5.75']],
    ['-0500', ['2027-01-01T00:00:00.000Z: -5']],
    ['UTC', ['2027-01-01T00:00:00.000Z: 0']],
  ])('gives each offset of %s with when it begins', (zone, expected) => {
    expect(year(zone)).toEqual(expected)
  })

  it('gives the one offset of a span without a change', () => {
    const at = Date.UTC(2027, 6, 1)
    expect(zoneOffsets(NY, at, at)).toEqual({ from: [at], seconds: [-4 * HOUR] })
  })

  it('finds two changes ten days apart', () => {
    const first = Date.UTC(2027, 4, 5, 3)
    const second = Date.UTC(2027, 4, 15, 3)
    const offsetAt = (t: number): number => (t >= first && t < second ? 0 : 1) * MS_PER_HOUR
    withSyntheticZone('Test/Ten_Day_Winter', offsetAt, () => {
      expect(year('Test/Ten_Day_Winter')).toEqual([
        '2027-01-01T00:00:00.000Z: 1',
        '2027-05-05T03:00:00.000Z: 0',
        '2027-05-15T03:00:00.000Z: 1',
      ])
    })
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

// #370: an occurrence's end is its start's wall-clock plus `durationMin`,
// resolved like the start, so an occurrence that itself spans a change ends at
// the right local time instead of an hour off.
describe('generateSeriesSeeds — end times across a DST change (#370)', () => {
  function endsOn(
    startMinutes: number,
    durationMin: number,
    from: string,
    to: string,
    timeZone: string = NY,
  ): { start: string; end: string }[] {
    const series = makeSeries({ freq: 'daily', timeZone, startMinutes, durationMin })
    const seeds = generateSeriesSeeds({
      series,
      window: { from: new Date(from), to: new Date(to) },
    })
    return seeds.map((s) => ({ start: s.startAt.toISOString(), end: s.endAt.toISOString() }))
  }

  it('ends 01:00 + 120 min at 03:00 EST on a fall-back night, not 02:00', () => {
    expect(endsOn(60, 120, '2026-10-31T00:00:00.000Z', '2026-11-02T12:00:00.000Z')).toEqual([
      { start: iso('2026-10-31T05:00:00.000Z'), end: iso('2026-10-31T07:00:00.000Z') },
      { start: iso('2026-11-01T05:00:00.000Z'), end: iso('2026-11-01T08:00:00.000Z') }, // 03:00 EST
      { start: iso('2026-11-02T06:00:00.000Z'), end: iso('2026-11-02T08:00:00.000Z') },
    ])
  })

  it('ends 01:00 + 120 min at 03:00 EDT on a spring-forward night, not 04:00', () => {
    expect(endsOn(60, 120, '2026-03-07T00:00:00.000Z', '2026-03-09T12:00:00.000Z')).toEqual([
      { start: iso('2026-03-07T06:00:00.000Z'), end: iso('2026-03-07T08:00:00.000Z') },
      { start: iso('2026-03-08T06:00:00.000Z'), end: iso('2026-03-08T07:00:00.000Z') }, // 03:00 EDT
      { start: iso('2026-03-09T05:00:00.000Z'), end: iso('2026-03-09T07:00:00.000Z') },
    ])
  })

  it('ends an occurrence crossing midnight into a fall-back day at 02:00 EST', () => {
    // Sat 23:00 EDT + 180 min = Sun 02:00 on the wall clock = 07:00Z (EST).
    expect(endsOn(23 * 60, 180, '2026-10-31T12:00:00.000Z', '2026-11-01T12:00:00.000Z')).toEqual([
      { start: iso('2026-11-01T03:00:00.000Z'), end: iso('2026-11-01T07:00:00.000Z') },
    ])
  })

  it('ends an occurrence crossing midnight into a spring-forward day at 03:00 EDT', () => {
    // Sat 23:00 EST + 240 min = Sun 03:00 on the wall clock = 07:00Z (EDT).
    expect(endsOn(23 * 60, 240, '2026-03-07T12:00:00.000Z', '2026-03-08T12:00:00.000Z')).toEqual([
      { start: iso('2026-03-08T04:00:00.000Z'), end: iso('2026-03-08T07:00:00.000Z') },
    ])
  })

  // Each end below is 30 real minutes short of `start + durationMin`, which is
  // where a real-minute end (before #370) would put it: 07:30Z, 03:30 EDT.
  it.each([
    {
      label: '01:30 + 60 min',
      startMinutes: 90,
      durationMin: 60,
      start: '2026-03-08T06:30:00.000Z',
    },
    {
      label: 'Sat 23:30 + 180 min',
      startMinutes: 23 * 60 + 30,
      durationMin: 180,
      start: '2026-03-08T04:30:00.000Z',
    },
  ])(
    'resolves an end inside the spring-forward gap to the instant it ends ($label)',
    ({ startMinutes, durationMin, start }) => {
      // The wall-clock sum is Sun 02:30, which does not exist: 03:00 EDT = 07:00Z.
      expect(
        endsOn(startMinutes, durationMin, '2026-03-07T12:00:00.000Z', '2026-03-08T12:00:00.000Z'),
      ).toEqual([{ start: iso(start), end: iso('2026-03-08T07:00:00.000Z') }])
    },
  )

  // #584: a start inside the gap moves forward to its end, 03:00 EDT (07:00Z),
  // and its end is measured from there, so the slot keeps its whole length and a
  // longer one never ends earlier. Measured from the skipped wall clock, 02:30 +
  // 60 min ended at 03:30 EDT, 02:00 + 75 min at 03:15 EDT (before + 60 min's
  // 04:00 EDT), and 02:50 + 15 min at 03:05 EDT (before + 10 min's 03:10 EDT).
  it.each([
    { label: '02:30 + 60 min, not 03:30', startMinutes: 150, durationMin: 60, end: '08:00' },
    { label: '02:00 + 60 min', startMinutes: 120, durationMin: 60, end: '08:00' },
    { label: '02:00 + 75 min, not 03:15', startMinutes: 120, durationMin: 75, end: '08:15' },
    { label: '02:50 + 10 min', startMinutes: 170, durationMin: 10, end: '07:10' },
    { label: '02:50 + 15 min, not 03:05', startMinutes: 170, durationMin: 15, end: '07:15' },
  ])(
    'measures the end of a start the gap moves forward from 03:00 EDT: $label',
    ({ startMinutes, durationMin, end }) => {
      expect(
        endsOn(startMinutes, durationMin, '2026-03-08T00:00:00.000Z', '2026-03-09T00:00:00.000Z'),
      ).toEqual([{ start: iso('2026-03-08T07:00:00.000Z'), end: iso(`2026-03-08T${end}:00.000Z`) }])
    },
  )

  it('resolves an end inside a fall-back fold to the first of the repeated time', () => {
    // 00:30 EDT + 60 min = 01:30, which happens at 05:30Z (EDT) and 06:30Z (EST).
    expect(endsOn(30, 60, '2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z')).toEqual([
      { start: iso('2026-11-01T04:30:00.000Z'), end: iso('2026-11-01T05:30:00.000Z') },
    ])
  })

  // A slot a day or more long ends at its wall-clock end, the start plus the
  // duration on the clock, so its real length gains or loses the changed hour.
  const SAT_10_00 = 10 * 60
  const ONE_DAY = 24 * 60
  const ONE_DAY_AND_AN_HOUR = 25 * 60
  const TWO_DAYS = 48 * 60
  it.each([
    // Sat 10:00 EST (15:00Z) across the spring-forward: 23 real hours to Sun 10:00.
    {
      durationMin: ONE_DAY,
      from: '2026-03-07',
      start: '2026-03-07T15:00:00.000Z',
      end: '2026-03-08T14:00:00.000Z',
      local: 'Sun 10:00 EDT',
    },
    {
      durationMin: ONE_DAY_AND_AN_HOUR,
      from: '2026-03-07',
      start: '2026-03-07T15:00:00.000Z',
      end: '2026-03-08T15:00:00.000Z',
      local: 'Sun 11:00 EDT',
    },
    {
      durationMin: TWO_DAYS,
      from: '2026-03-07',
      start: '2026-03-07T15:00:00.000Z',
      end: '2026-03-09T14:00:00.000Z',
      local: 'Mon 10:00 EDT',
    },
    // Sat 10:00 EDT (14:00Z) across the fall-back: 25 real hours to Sun 10:00.
    {
      durationMin: ONE_DAY,
      from: '2026-10-31',
      start: '2026-10-31T14:00:00.000Z',
      end: '2026-11-01T15:00:00.000Z',
      local: 'Sun 10:00 EST',
    },
    {
      durationMin: ONE_DAY_AND_AN_HOUR,
      from: '2026-10-31',
      start: '2026-10-31T14:00:00.000Z',
      end: '2026-11-01T16:00:00.000Z',
      local: 'Sun 11:00 EST',
    },
    {
      durationMin: TWO_DAYS,
      from: '2026-10-31',
      start: '2026-10-31T14:00:00.000Z',
      end: '2026-11-02T15:00:00.000Z',
      local: 'Mon 10:00 EST',
    },
  ])(
    'ends a $durationMin-minute slot from Sat $from 10:00 at its wall-clock end, $local',
    ({ durationMin, from, start, end }) => {
      expect(
        endsOn(SAT_10_00, durationMin, `${from}T12:00:00.000Z`, `${from}T23:00:00.000Z`),
      ).toEqual([{ start: iso(start), end: iso(end) }])
    },
  )

  // Nuuk's gap (Sat 23:00-24:00) ends the day, so a START inside it moves back
  // an hour to keep its day. An END has no day to keep (#579): inside any gap it
  // resolves to the gap's end, Sun 00:00 (UTC-1) = 01:00Z, as New York's 01:30 +
  // 60 min ends at 03:00 EDT. A moved-back end could stand before a shorter
  // slot's end (22:00 + 90 min ended at 22:30, 30 real minutes).
  it.each([
    {
      label: 'Sat 22:00 + 90 min, 60 real minutes, not the moved-back 22:30',
      startMinutes: 22 * 60,
      durationMin: 90,
      start: '2026-03-29T00:00:00.000Z', // 22:00 (UTC-2)
    },
    {
      label: 'Sat 22:00 + 60 min, the skipped 23:00',
      startMinutes: 22 * 60,
      durationMin: 60,
      start: '2026-03-29T00:00:00.000Z', // 22:00 (UTC-2)
    },
    {
      label: 'Sat 22:45 + 30 min, 15 real minutes, not the moved-back 22:15',
      startMinutes: 22 * 60 + 45,
      durationMin: 30,
      start: '2026-03-29T00:45:00.000Z', // 22:45 (UTC-2)
    },
    {
      label: 'Sat 23:15 + 30 min, a start moved back to 22:15, 45 real minutes',
      startMinutes: 23 * 60 + 15,
      durationMin: 30,
      start: '2026-03-29T00:15:00.000Z', // 22:15 (UTC-2)
    },
  ])('resolves an end inside a day-ending gap to the gap end: $label', (row) => {
    expect(
      endsOn(
        row.startMinutes,
        row.durationMin,
        '2026-03-28T12:00:00.000Z',
        '2026-03-29T12:00:00.000Z',
        NUUK,
      ),
    ).toEqual([{ start: iso(row.start), end: iso('2026-03-29T01:00:00.000Z') }])
  })

  it('moves a start inside a day-ending gap back and ends it at the wall-clock sum (Nuuk)', () => {
    // Sat 23:15 moves back to 22:15 (UTC-2) = 00:15Z; 23:15 + 60 min = Sun 00:15
    // (UTC-1) = 01:15Z, 60 real minutes on.
    expect(
      endsOn(23 * 60 + 15, 60, '2026-03-28T12:00:00.000Z', '2026-03-29T12:00:00.000Z', NUUK),
    ).toEqual([{ start: iso('2026-03-29T00:15:00.000Z'), end: iso('2026-03-29T01:15:00.000Z') }])
  })

  // #579: for a fixed start, a longer slot never ends earlier, and every slot
  // ends after its start. Every quarter-hour start of each change night (both
  // gaps and both repeated hours, New York and Nuuk) across quarter-hour lengths,
  // and every minute of New York's mid-day gap across five-minute lengths
  // (#584: a start there moves forward to 03:00 EDT, and 02:00 + 60 min once
  // ended at 08:00Z, + 75 min at 07:15Z; 02:50 + 10 min at 07:10Z, + 15 at 07:05Z).
  const QUARTER_HOUR = 15
  const FIVE_MINUTES = 5
  const NY_GAP_START = 2 * 60
  const MINUTES_PER_HOUR = 60
  const MINUTES_PER_DAY = 24 * 60
  const LONGEST_SWEPT = 180
  const steps = (count: number, step: number, first: number): number[] =>
    Array.from({ length: count }, (_, i) => first + i * step)
  const sweptStarts = steps(MINUTES_PER_DAY / QUARTER_HOUR, QUARTER_HOUR, 0)
  const sweptLengths = steps(LONGEST_SWEPT / QUARTER_HOUR, QUARTER_HOUR, QUARTER_HOUR)
  const nyGapStarts = steps(MINUTES_PER_HOUR, 1, NY_GAP_START)
  const fineLengths = steps(LONGEST_SWEPT / FIVE_MINUTES, FIVE_MINUTES, FIVE_MINUTES)
  const NY_SPRING = '2026-03-07T12:00:00.000Z'
  it.each([
    { zone: NY, night: 'spring-forward', from: NY_SPRING },
    { zone: NY, night: 'spring-forward gap, every minute', from: NY_SPRING, fine: true },
    { zone: NY, night: 'fall-back', from: '2026-10-31T12:00:00.000Z' },
    { zone: NUUK, night: 'spring-forward', from: '2026-03-28T12:00:00.000Z' },
    { zone: NUUK, night: 'fall-back', from: '2026-10-24T12:00:00.000Z' },
  ])('never ends a longer slot earlier than a shorter one ($zone $night)', (night) => {
    const { zone, from } = night
    // A real day from noon UTC holds each zone's whole change night.
    const to = new Date(new Date(from).getTime() + MS_PER_DAY).toISOString()
    const starts = 'fine' in night ? nyGapStarts : sweptStarts
    const lengths = 'fine' in night ? fineLengths : sweptLengths
    const violations: string[] = []
    for (const startMinutes of starts) {
      const runs = lengths.map((durationMin) => endsOn(startMinutes, durationMin, from, to, zone))
      runs[0]!.forEach(({ start }, slot) => {
        let previous = start
        for (const [i, run] of runs.entries()) {
          const { end } = run[slot]!
          if (end <= start || end < previous) {
            violations.push(
              `rule ${startMinutes}: ${start} + ${lengths[i]} min ends ${end}, after ${previous}`,
            )
          }
          previous = end
        }
      })
    }
    expect(violations).toEqual([])
  })
})

// #150: a wall time a spring-forward skips names no instant. It resolves to
// the first instant after the gap while that is still on the requested local
// date; when the gap ends the day, it moves back by the gap's length instead.
describe('wallClockToUtc — spring-forward gap (#150)', () => {
  it('resolves a skipped local midnight to the first instant of that day', () => {
    // Santiago: Sunday 2026-09-06 00:00 (UTC-4) jumps straight to 01:00 (UTC-3).
    expect(wallClockToUtc(SANTIAGO, 2026, 8, 6, 0, 0, 0, 0)).toEqual(
      new Date('2026-09-06T04:00:00.000Z'),
    )
  })

  it('resolves any wall time inside the gap to the instant the gap ends', () => {
    // New York: 2026-03-08 02:00 EST jumps to 03:00 EDT at 07:00Z.
    const gapEnd = new Date('2026-03-08T07:00:00.000Z')

    expect(wallClockToUtc(NY, 2026, 2, 8, 2, 0, 0, 0)).toEqual(gapEnd)
    expect(wallClockToUtc(NY, 2026, 2, 8, 2, 30, 0, 0)).toEqual(gapEnd)
    expect(wallClockToUtc(NY, 2026, 2, 8, 2, 59, 59, 999)).toEqual(gapEnd)
  })

  it('does the same east of UTC', () => {
    // Berlin: 2026-03-29 02:00 CET jumps to 03:00 CEST at 01:00Z.
    expect(wallClockToUtc(BERLIN, 2026, 2, 29, 2, 30, 0, 0)).toEqual(
      new Date('2026-03-29T01:00:00.000Z'),
    )
  })

  it('does the same for a 30-minute gap', () => {
    // Lord Howe: 2026-10-04 02:00 (UTC+10:30) jumps to 02:30 (UTC+11) at 15:30Z.
    expect(wallClockToUtc(LORD_HOWE, 2026, 9, 4, 2, 15, 0, 0)).toEqual(
      new Date('2026-10-03T15:30:00.000Z'),
    )
  })

  it('does the same for a 2-hour gap', () => {
    // Troll: 2026-03-29 01:00 (UTC+0) jumps to 03:00 (UTC+2) at 01:00Z.
    const gapEnd = new Date('2026-03-29T01:00:00.000Z')

    expect(wallClockToUtc(TROLL, 2026, 2, 29, 1, 0, 0, 0)).toEqual(gapEnd)
    expect(wallClockToUtc(TROLL, 2026, 2, 29, 2, 30, 0, 0)).toEqual(gapEnd)
  })

  it.each([NUUK, SCORESBYSUND])(
    'keeps a wall time on its own day when the gap ends that day (%s)',
    (zone) => {
      // Saturday 2026-03-28 23:00-24:00 is skipped; the gap ends at Sunday
      // 00:00 (01:00Z). Moved back an hour, each stays on Saturday at UTC-2.
      expect(wallClockToUtc(zone, 2026, 2, 28, 23, 0, 0, 0)).toEqual(
        new Date('2026-03-29T00:00:00.000Z'),
      )
      expect(wallClockToUtc(zone, 2026, 2, 28, 23, 15, 0, 0)).toEqual(
        new Date('2026-03-29T00:15:00.000Z'),
      )
      expect(wallClockToUtc(zone, 2026, 2, 28, 23, 59, 59, 999)).toEqual(
        new Date('2026-03-29T00:59:59.999Z'),
      )
      // Sunday's own midnight exists and is where the gap ends.
      expect(wallClockToUtc(zone, 2026, 2, 29, 0, 0, 0, 0)).toEqual(
        new Date('2026-03-29T01:00:00.000Z'),
      )
    },
  )

  it('keeps the first instant after a gap a whole day long', () => {
    // Apia skipped Friday 2011-12-30 entirely: Thursday 24:00 (UTC-10) became
    // Saturday 00:00 (UTC+14) at 10:00Z. Moved back a day would be Thursday,
    // no closer to Friday, so the gap's end stands.
    expect(wallClockToUtc(APIA, 2011, 11, 30, 12, 0, 0, 0)).toEqual(
      new Date('2011-12-30T10:00:00.000Z'),
    )
  })

  it('leaves the wall times either side of the gap where they are', () => {
    expect(wallClockToUtc(NY, 2026, 2, 8, 1, 59, 59, 999)).toEqual(
      new Date('2026-03-08T06:59:59.999Z'),
    )
    expect(wallClockToUtc(NY, 2026, 2, 8, 3, 0, 0, 0)).toEqual(new Date('2026-03-08T07:00:00.000Z'))
  })
})

// #294: a wall time a fall-back repeats names two instants. Every zone takes
// the first (the earlier instant, still on the summer offset), as Temporal's
// 'compatible' and 'earlier' disambiguation do.
describe('wallClockToUtc — repeated fall-back hour (#294)', () => {
  it('takes the first occurrence west of UTC', () => {
    // New York: 01:30 on 2026-11-01 happens at 05:30Z (EDT) and again at 06:30Z (EST).
    expect(wallClockToUtc(NY, 2026, 10, 1, 1, 30, 0, 0)).toEqual(
      new Date('2026-11-01T05:30:00.000Z'),
    )
  })

  it('takes the first occurrence east of UTC', () => {
    // Berlin: 02:30 on 2026-10-25 happens at 00:30Z (CEST) and again at 01:30Z (CET).
    expect(wallClockToUtc(BERLIN, 2026, 9, 25, 2, 30, 0, 0)).toEqual(
      new Date('2026-10-25T00:30:00.000Z'),
    )
  })

  it('takes the first occurrence of a 30-minute overlap', () => {
    // Lord Howe: 01:45 on 2026-04-05 happens at 14:45Z (UTC+11) and again at
    // 15:15Z (UTC+10:30).
    expect(wallClockToUtc(LORD_HOWE, 2026, 3, 5, 1, 45, 0, 0)).toEqual(
      new Date('2026-04-04T14:45:00.000Z'),
    )
  })

  it('leaves the wall times either side of the repeated hour where they are', () => {
    // Berlin 2026-10-25: 01:59 is only CEST, 03:00 and noon only CET.
    expect(wallClockToUtc(BERLIN, 2026, 9, 25, 1, 59, 0, 0)).toEqual(
      new Date('2026-10-24T23:59:00.000Z'),
    )
    expect(wallClockToUtc(BERLIN, 2026, 9, 25, 3, 0, 0, 0)).toEqual(
      new Date('2026-10-25T02:00:00.000Z'),
    )
    expect(wallClockToUtc(BERLIN, 2026, 9, 25, 12, 0, 0, 0)).toEqual(
      new Date('2026-10-25T11:00:00.000Z'),
    )
  })
})

const MS_PER_HOUR = 60 * 60 * 1000

/**
 * Runs `fn` with `zone` read through `offsetAt` (UTC ms → offset ms) instead of
 * the tzdb, for two changes closer together than any real zone has them today
 * (#380). `zonedWallClock` caches its formatter per zone, so each name used here
 * must be used nowhere else.
 */
function withSyntheticZone<T>(zone: string, offsetAt: (utcMs: number) => number, fn: () => T): T {
  const Real = Intl.DateTimeFormat
  const pad = (n: number): string => String(n).padStart(2, '0')
  const Fake = function (...args: ConstructorParameters<typeof Real>) {
    if (args[1]?.timeZone !== zone) return new Real(...args)
    return {
      formatToParts(instant: Date): Intl.DateTimeFormatPart[] {
        const at = Math.floor(instant.getTime() / 1000) * 1000
        const wall = new Date(at + offsetAt(at))
        return [
          { type: 'year', value: String(wall.getUTCFullYear()) },
          { type: 'month', value: pad(wall.getUTCMonth() + 1) },
          { type: 'day', value: pad(wall.getUTCDate()) },
          { type: 'hour', value: pad(wall.getUTCHours()) },
          { type: 'minute', value: pad(wall.getUTCMinutes()) },
          { type: 'second', value: pad(wall.getUTCSeconds()) },
        ]
      },
    }
  } as unknown as typeof Real
  vi.stubGlobal('Intl', Object.assign(Object.create(Intl) as typeof Intl, { DateTimeFormat: Fake }))
  try {
    return fn()
  } finally {
    vi.unstubAllGlobals()
  }
}

// #380: `firstReading`'s `earlier < found` guard and its call from the
// recorrected branch only change an answer when two offset changes fall within
// about a day of each other; the closest pair in tzdb 2026e is four days apart
// (Africa/Freetown, 1939). Synthetic zones pin both.
describe('wallClockToUtc — two changes hours apart (synthetic zones, #380)', () => {
  it('keeps the first reading when the zone was on the later offset a day before', () => {
    // UTC-5, with six hours of UTC-4 from 2026-01-10 00:00Z to 06:00Z: 01:00 on
    // the 10th happens at 05:00Z (UTC-4) and again at 06:00Z (UTC-5). The offset
    // a day before is UTC-5, whose reading (06:00Z) is the second one.
    const start = Date.parse('2026-01-10T00:00:00Z')
    const end = Date.parse('2026-01-10T06:00:00Z')
    const offsetAt = (t: number): number => (t >= start && t < end ? -4 : -5) * MS_PER_HOUR
    withSyntheticZone('Test/Six_Hour_Summer', offsetAt, () => {
      const second = zonedWallClock('Test/Six_Hour_Summer', new Date('2026-01-10T06:00:00Z'))
      expect(second).toEqual({ year: 2026, month: 0, day: 10, hour: 1, minute: 0, second: 0 })
      expect(wallClockToUtc('Test/Six_Hour_Summer', 2026, 0, 10, 1, 0, 0, 0)).toEqual(
        new Date('2026-01-10T05:00:00.000Z'),
      )
    })
  })

  it('takes the first reading when the guess straddles two fall-backs', () => {
    // UTC+3 → UTC+2 at 2026-01-10 00:00Z → UTC+1 at 02:00Z: 02:00 on the 10th
    // happens at 23:00Z on the 9th (UTC+3) and again at 00:00Z (UTC+2). The guess
    // reads UTC+1 and its correction UTC+2, so the recorrected branch finds the
    // second reading and must still look a day back for the first.
    const first = Date.parse('2026-01-10T00:00:00Z')
    const second = Date.parse('2026-01-10T02:00:00Z')
    const offsetAt = (t: number): number => (t < first ? 3 : t < second ? 2 : 1) * MS_PER_HOUR
    withSyntheticZone('Test/Double_Fall_Back', offsetAt, () => {
      const later = zonedWallClock('Test/Double_Fall_Back', new Date('2026-01-10T00:00:00Z'))
      expect(later).toEqual({ year: 2026, month: 0, day: 10, hour: 2, minute: 0, second: 0 })
      expect(wallClockToUtc('Test/Double_Fall_Back', 2026, 0, 10, 2, 0, 0, 0)).toEqual(
        new Date('2026-01-09T23:00:00.000Z'),
      )
    })
  })
})

describe('generateSeriesSeeds — a slot inside a repeated fall-back hour (#294)', () => {
  it('places a daily 02:30 in Berlin on its first occurrence', () => {
    const series = makeSeries({ freq: 'daily', timeZone: BERLIN, startMinutes: 2 * 60 + 30 })
    const window: GenerationWindow = {
      from: new Date('2026-10-24T00:00:00.000Z'),
      to: new Date('2026-10-26T12:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-10-24T00:30:00.000Z'), // Saturday 02:30 CEST
      iso('2026-10-25T00:30:00.000Z'), // Sunday's first 02:30, still CEST
      iso('2026-10-26T01:30:00.000Z'), // Monday 02:30 CET
    ])
  })
})

// #297 probe: a window opening BETWEEN the two readings of a repeated hour. The
// slot's one occurrence is its first reading, already past, so it is skipped:
// no second-reading duplicate, no crash, and the next day is unaffected.
describe('generateSeriesSeeds — a window opening inside a repeated hour (#297)', () => {
  it.each([
    {
      zone: 'Pacific/Chatham',
      startMinutes: 3 * 60,
      // 2026-04-05 03:45 CHADT (+13:45) -> 02:45 CHAST (+12:45): 03:00 is read at 13:15Z and 14:15Z.
      before: '2026-04-04T13:00:00.000Z',
      between: '2026-04-04T13:45:00.000Z',
      first: '2026-04-04T13:15:00.000Z',
      next: '2026-04-05T14:15:00.000Z',
    },
    {
      zone: TROLL,
      startMinutes: 2 * 60,
      // 2026-10-25 03:00 CEST (+2) -> 01:00 UTC (+0): 02:00 is read at 00:00Z and 02:00Z.
      before: '2026-10-24T23:30:00.000Z',
      between: '2026-10-25T01:00:00.000Z',
      first: '2026-10-25T00:00:00.000Z',
      next: '2026-10-26T02:00:00.000Z',
    },
  ])('$zone: a past first reading is skipped once, never duplicated', (c) => {
    const series = makeSeries({ freq: 'daily', timeZone: c.zone, startMinutes: c.startMinutes })
    const to = new Date(new Date(c.next).getTime() + MS_PER_DAY)
    const run = (from: string): string[] =>
      starts(generateSeriesSeeds({ series, window: { from: new Date(from), to } }))

    expect(run(c.before)).toContain(iso(c.first))
    expect(run(c.between)).not.toContain(iso(c.first))
    expect(run(c.between)[0]).toBe(iso(c.next))
    expect(new Set(run(c.between)).size).toBe(run(c.between).length)
  })
})

describe('generateSeriesSeeds — a slot inside a spring-forward gap (#150)', () => {
  it('places a skipped-midnight slot on its own day, at the first instant after the gap', () => {
    // Daily 00:00 in Santiago; Sunday 2026-09-06 has no midnight.
    const series = makeSeries({ freq: 'daily', timeZone: SANTIAGO, startMinutes: 0 })
    const window: GenerationWindow = {
      from: new Date('2026-09-05T00:00:00.000Z'),
      to: new Date('2026-09-07T12:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-09-05T04:00:00.000Z'), // UTC-4: Saturday 00:00 local
      iso('2026-09-06T04:00:00.000Z'), // Sunday 01:00 local, not Saturday 23:00
      iso('2026-09-07T03:00:00.000Z'), // UTC-3: Monday 00:00 local
    ])
  })

  it.each([NUUK, SCORESBYSUND])(
    'gives a daily 23:00 one occurrence per local day when the gap ends the day (%s)',
    (zone) => {
      const series = makeSeries({ freq: 'daily', timeZone: zone, startMinutes: 23 * 60 })
      const window: GenerationWindow = {
        from: new Date('2026-03-27T00:00:00.000Z'),
        to: new Date('2026-03-31T12:00:00.000Z'),
      }
      const seeds = generateSeriesSeeds({ series, window })

      expect(starts(seeds)).toEqual([
        iso('2026-03-27T01:00:00.000Z'), // Thursday 23:00 (UTC-2)
        iso('2026-03-28T01:00:00.000Z'), // Friday 23:00 (UTC-2)
        iso('2026-03-29T00:00:00.000Z'), // Saturday 22:00 (UTC-2), not Sunday 00:00
        iso('2026-03-30T00:00:00.000Z'), // Sunday 23:00 (UTC-1)
        iso('2026-03-31T00:00:00.000Z'), // Monday 23:00 (UTC-1)
      ])
      expect(seeds.map((s) => zonedWallClock(zone, s.startAt).day)).toEqual([26, 27, 28, 29, 30])
    },
  )

  it('keeps a weekly Saturday 23:15 on Saturday, inside its own week (America/Nuuk)', () => {
    const series = makeSeries({
      freq: 'weekly',
      weekdays: [6],
      timeZone: NUUK,
      startMinutes: 23 * 60 + 15,
    })
    const window: GenerationWindow = {
      from: new Date('2026-03-20T00:00:00.000Z'),
      to: new Date('2026-04-06T00:00:00.000Z'),
    }
    const seeds = generateSeriesSeeds({ series, window })
    const nextWeekStart = wallClockToUtc(NUUK, 2026, 2, 29, 0, 0, 0, 0)

    expect(starts(seeds)).toEqual([
      iso('2026-03-22T01:15:00.000Z'), // Saturday 03-21 23:15 (UTC-2)
      iso('2026-03-29T00:15:00.000Z'), // Saturday 03-28 22:15 (UTC-2)
      iso('2026-04-05T00:15:00.000Z'), // Saturday 04-04 23:15 (UTC-1)
    ])
    expect(zonedWallClock(NUUK, seeds[1]!.startAt)).toMatchObject({ month: 2, day: 28, hour: 22 })
    expect(seeds[1]!.startAt.getTime()).toBeLessThan(nextWeekStart.getTime())
  })
})

// #597: one formatter per zone, built on first use and reused after.
describe('zonedWallClock formatter reuse', () => {
  it('builds one Intl.DateTimeFormat per zone however often it is called', () => {
    const Real = Intl.DateTimeFormat
    const construct = vi.fn()
    const Spy = function (this: unknown, ...args: ConstructorParameters<typeof Real>) {
      construct(...args)
      return new Real(...args)
    } as unknown as typeof Real
    vi.stubGlobal(
      'Intl',
      Object.assign(Object.create(Intl) as typeof Intl, { DateTimeFormat: Spy }),
    )
    try {
      const instant = new Date('2026-06-01T12:00:00Z')
      const zone = 'Asia/Kolkata' // untouched by any other test, so its first call is cold
      const first = zonedWallClock(zone, instant)
      for (let i = 0; i < 50; i++) zonedWallClock(zone, instant)
      expect(construct).toHaveBeenCalledTimes(1)
      expect(first).toEqual({ year: 2026, month: 5, day: 1, hour: 17, minute: 30, second: 0 })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('still throws for an invalid zone, every time', () => {
    expect(() => zonedWallClock('Not/AZone', new Date(0))).toThrow(RangeError)
    expect(() => zonedWallClock('Not/AZone', new Date(0))).toThrow(RangeError)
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

// #208: in a zone whose DST change falls at midnight, the start's local day
// still begins on that day: at the gap's end when midnight is skipped, at its
// first reading when it is repeated, never on the evening before.
describe('ruleEditWindow — a zone whose DST change is at midnight', () => {
  const HAVANA = 'America/Havana'
  const before = new Date('2026-01-01T12:00:00.000Z')

  it.each([
    // Santiago springs forward Sun 2026-09-06 00:00 (UTC-4) to 01:00 (UTC-3).
    [SANTIAGO, '2026-09-06T12:00:00.000Z', '2026-09-06T04:00:00.000Z'],
    // Santiago falls back at Sun 2026-04-05 00:00 (UTC-3) to Sat 23:00 (UTC-4).
    [SANTIAGO, '2026-04-05T13:00:00.000Z', '2026-04-05T04:00:00.000Z'],
    // Havana springs forward Sun 2026-03-08 00:00 (UTC-5) to 01:00 (UTC-4).
    [HAVANA, '2026-03-08T13:00:00.000Z', '2026-03-08T05:00:00.000Z'],
    // Havana falls back Sun 2026-11-01 01:00 (UTC-4) to 00:00 (UTC-5): midnight repeats.
    [HAVANA, '2026-11-01T14:00:00.000Z', '2026-11-01T04:00:00.000Z'],
  ])('%s: a start at %s floors at %s, on its own local day', (zone, start, floor) => {
    const startsAt = new Date(start)
    const window = ruleEditWindow(before, { startsAt, timeZone: zone })
    expect(window.from.toISOString()).toBe(floor)
    const day = zonedWallClock(zone, window.from)
    const startDay = zonedWallClock(zone, startsAt)
    expect([day.year, day.month, day.day]).toEqual([startDay.year, startDay.month, startDay.day])
    expect(window.from.getTime()).toBeLessThanOrEqual(startsAt.getTime())
  })

  it('keeps the first day of a Santiago series that starts on the spring-forward Sunday', () => {
    const startsAt = new Date('2026-09-06T12:00:00.000Z') // Sun 09:00 (UTC-3)
    const window = ruleEditWindow(before, { startsAt, timeZone: SANTIAGO })
    const series = makeSeries({
      freq: 'weekly',
      weekdays: [6, 0, 1],
      timeZone: SANTIAGO,
      startMinutes: 8 * 60,
      until: new Date('2026-09-08T02:59:59.999Z'), // Mon 23:59:59.999 (UTC-3)
      generatedThrough: new Date(window.from.getTime() - 1),
    })
    // Saturday is before the first day; Sunday and Monday are kept.
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-09-06T11:00:00.000Z'),
      iso('2026-09-07T11:00:00.000Z'),
    ])
  })
})

// #208: a weekly row stored with no weekdays (the schema refuses one, an old
// or hand-edited row may hold it) lists no day, as its pattern words and its
// weekly target read it: no occurrence, and no throw that stops the sweep.
describe('generateSeriesSeeds — a weekly row with no weekdays', () => {
  it('generates nothing instead of throwing', () => {
    const series = makeSeries({ freq: 'weekly', weekdays: null, timeZone: NY })
    const window: GenerationWindow = {
      from: new Date('2026-09-01T00:00:00.000Z'),
      to: new Date('2026-09-15T00:00:00.000Z'),
    }
    expect(generateSeriesSeeds({ series, window })).toEqual([])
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

// cybond-specs#46: one weekday's overrides. Fill fields fall back to the
// series; a variant's own time resolves per day, DST included.
describe('generateSeriesSeeds — day variants', () => {
  const blocks: DetailBlock[] = [{ id: 'n1', kind: 'note', text: 'Warm up', shared: false }]

  it('takes title, description, details and time from the weekday variant, the series elsewhere', () => {
    const series = makeSeries({
      freq: 'weekly',
      weekdays: [1, 3],
      description: 'Series notes',
      dayVariants: [
        {
          weekday: 1,
          title: 'Morning A',
          description: 'Notes A',
          details: blocks,
          startMinutes: 7 * 60,
          durationMin: 45,
        },
      ],
    })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'), // Monday
      to: new Date('2026-01-08T00:00:00.000Z'),
    }
    const seeds = generateSeriesSeeds({ series, window })
    expect(seeds.map((s) => [s.title, s.description, s.details, s.startAt, s.endAt])).toEqual([
      [
        'Morning A',
        'Notes A',
        blocks,
        new Date('2026-01-05T07:00:00.000Z'),
        new Date('2026-01-05T07:45:00.000Z'),
      ],
      [
        'Gym',
        'Series notes',
        [],
        new Date('2026-01-07T10:00:00.000Z'),
        new Date('2026-01-07T11:00:00.000Z'),
      ],
    ])
  })

  it('a variant that names only some fields keeps the series value for the rest', () => {
    const series = makeSeries({
      freq: 'daily',
      description: 'Series notes',
      details: blocks,
      dayVariants: [
        { weekday: 2, description: null },
        { weekday: 3, durationMin: 15 },
      ],
    })
    const window: GenerationWindow = {
      from: new Date('2026-01-06T00:00:00.000Z'), // Tuesday
      to: new Date('2026-01-08T00:00:00.000Z'),
    }
    const [tuesday, wednesday] = generateSeriesSeeds({ series, window })
    expect(tuesday).toMatchObject({ title: 'Gym', description: null, details: blocks })
    expect(tuesday!.endAt).toEqual(new Date('2026-01-06T11:00:00.000Z'))
    expect(wednesday).toMatchObject({ title: 'Gym', description: 'Series notes' })
    expect(wednesday!.startAt).toEqual(new Date('2026-01-07T10:00:00.000Z'))
    expect(wednesday!.endAt).toEqual(new Date('2026-01-07T10:15:00.000Z'))
  })

  it('onlyWeekday keeps the seeds of that weekday alone', () => {
    const series = makeSeries({ freq: 'daily', dayVariants: [{ weekday: 1, startMinutes: 60 }] })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'),
      to: new Date('2026-01-19T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window, onlyWeekday: 1 }))).toEqual([
      iso('2026-01-05T01:00:00.000Z'),
      iso('2026-01-12T01:00:00.000Z'),
    ])
  })

  it('a variant start before the anchor mark on the anchor day is skipped, as the base is (R1)', () => {
    const series = makeSeries({
      freq: 'daily',
      startMinutes: 12 * 60,
      generatedThrough: new Date('2026-01-05T08:59:00.000Z'), // anchor Monday 09:00 less 1 min
      dayVariants: [{ weekday: 1, startMinutes: 8 * 60 }],
    })
    const window: GenerationWindow = {
      from: new Date('2026-01-05T00:00:00.000Z'),
      to: new Date('2026-01-07T00:00:00.000Z'),
    }
    expect(starts(generateSeriesSeeds({ series, window }))).toEqual([
      iso('2026-01-06T12:00:00.000Z'),
    ])
  })

  it('resolves each variant time per day across spring forward (America/New_York)', () => {
    const series = makeSeries({
      freq: 'daily',
      timeZone: NY,
      startMinutes: 10 * 60,
      dayVariants: [
        { weekday: 0, startMinutes: 2 * 60 + 30, durationMin: 60 },
        { weekday: 1, startMinutes: 7 * 60 + 30 },
      ],
    })
    const window: GenerationWindow = {
      from: new Date('2026-03-01T05:00:00.000Z'), // Sun 00:00 EST
      to: new Date('2026-03-10T04:00:00.000Z'), // Tue 00:00 EDT
    }
    const seeds = generateSeriesSeeds({ series, window })
    const at = (day: string): [string, string] => {
      const seed = seeds.find((s) => s.startAt.toISOString().startsWith(day))!
      return [seed.startAt.toISOString(), seed.endAt.toISOString()]
    }
    // Sunday 02:30 EST; a week later 02:30 is skipped, so 03:00 EDT, ending 04:00.
    expect(at('2026-03-01T07')).toEqual([iso('2026-03-01T07:30:00Z'), iso('2026-03-01T08:30:00Z')])
    expect(at('2026-03-08T07')).toEqual([iso('2026-03-08T07:00:00Z'), iso('2026-03-08T08:00:00Z')])
    // Monday 07:30 on both offsets.
    expect(at('2026-03-02T12')).toEqual([iso('2026-03-02T12:30:00Z'), iso('2026-03-02T13:30:00Z')])
    expect(at('2026-03-09T11')).toEqual([iso('2026-03-09T11:30:00Z'), iso('2026-03-09T12:30:00Z')])
    // The base time on the other days, both offsets.
    expect(at('2026-03-03T15')).toEqual([iso('2026-03-03T15:00:00Z'), iso('2026-03-03T16:00:00Z')])
    expect(seeds).toHaveLength(9)
  })

  it('resolves a variant time in the repeated fall-back hour to its first reading', () => {
    const series = makeSeries({
      freq: 'weekly',
      weekdays: [0, 1],
      timeZone: NY,
      dayVariants: [{ weekday: 0, startMinutes: 90, durationMin: 30 }],
    })
    const window: GenerationWindow = {
      from: new Date('2026-11-01T04:00:00.000Z'), // Sun 00:00 EDT
      to: new Date('2026-11-03T05:00:00.000Z'),
    }
    expect(
      generateSeriesSeeds({ series, window }).map((s) => [
        s.startAt.toISOString(),
        s.endAt.toISOString(),
      ]),
    ).toEqual([
      // 01:30 EDT, the first of the two; 30 minutes later the wall clock reads 02:00 EST.
      [iso('2026-11-01T05:30:00Z'), iso('2026-11-01T07:00:00Z')],
      [iso('2026-11-02T15:00:00Z'), iso('2026-11-02T16:00:00Z')],
    ])
  })
})

// cybond-specs#58: one seed per slot on each matching day, each carrying the
// number of its slot.
describe('generateSeriesSeeds: several times a day', () => {
  // Monday 2026-01-05 to the end of Wednesday 2026-01-07.
  const window: GenerationWindow = {
    from: new Date('2026-01-05T00:00:00.000Z'),
    to: new Date('2026-01-08T00:00:00.000Z'),
  }
  const evening = { slot: 2, startMinutes: 1080, durationMin: 30, title: 'Evening gym' }
  const day = 5
  const at = (d: number, time: string): string => `2026-01-0${d}T${time}:00.000Z`
  const brief = (series: GenerationSeries, args = {}): (readonly [string, number])[] =>
    generateSeriesSeeds({ series, window, ...args }).map((seed) => [
      seed.startAt.toISOString(),
      seed.seriesSlot,
    ])

  it('stamps slot 0 on the series own time', () => {
    expect(brief(makeSeries())).toEqual([
      [at(5, '10:00'), 0],
      [at(6, '10:00'), 0],
      [at(7, '10:00'), 0],
    ])
  })

  it('makes every slot of a day in time order, with its own length and title', () => {
    const slots = [evening, { slot: 1, startMinutes: 420, durationMin: 20 }]
    const seeds = generateSeriesSeeds({ series: makeSeries({ slots }), window }).slice(0, 3)
    expect(
      seeds.map((seed) => [seed.title, seed.startAt.toISOString(), seed.endAt.toISOString()]),
    ).toEqual([
      ['Gym', at(day, '07:00'), at(day, '07:20')],
      ['Gym', at(day, '10:00'), at(day, '11:00')],
      ['Evening gym', at(day, '18:00'), at(day, '18:30')],
    ])
    expect(seeds.map((seed) => seed.seriesSlot)).toEqual([1, 0, 2])
  })

  it('makes a slot only on its own weekdays, read through the variant of that slot', () => {
    const series = makeSeries({
      slots: [{ ...evening, weekdays: [2] }],
      dayVariants: [
        { weekday: 2, title: 'Short', durationMin: 15 },
        { weekday: 2, slot: 2, startMinutes: 1200, description: 'Late', details: [] },
      ],
    })
    const seeds = generateSeriesSeeds({ series, window })
    expect(
      seeds.map((s) => [s.title, s.description, s.startAt.toISOString(), s.endAt.toISOString()]),
    ).toEqual([
      ['Gym', null, at(5, '10:00'), at(5, '11:00')],
      ['Short', null, at(6, '10:00'), at(6, '10:15')],
      ['Evening gym', 'Late', at(6, '20:00'), at(6, '20:30')],
      ['Gym', null, at(7, '10:00'), at(7, '11:00')],
    ])
  })

  it('lets a kept occurrence hold only its own slot of the day', () => {
    const series = makeSeries({ slots: [evening] })
    const kept = (slot: number | null, time: string): object => ({
      keptSlotStarts: [{ startAt: new Date(at(5, time)), slot }],
    })
    // Moved to 14:00 and fixed there: the morning is held, the evening is not.
    expect(brief(series, kept(0, '14:00')).slice(0, 2)).toEqual([
      [at(5, '18:00'), 2],
      [at(6, '10:00'), 0],
    ])
    expect(brief(series, kept(2, '14:00')).slice(0, 2)).toEqual([
      [at(5, '10:00'), 0],
      [at(6, '10:00'), 0],
    ])
    // From a slot that was removed: it holds none of today's.
    expect(brief(series, kept(1, '14:00')).slice(0, 2)).toEqual([
      [at(5, '10:00'), 0],
      [at(5, '18:00'), 2],
    ])
  })

  it('reads a kept occurrence of a merged series as the nearest slot of its day', () => {
    const series = makeSeries({ slots: [evening] })
    const kept = (time: string): object => ({
      keptSlotStarts: [{ startAt: new Date(at(5, time)), slot: null }],
    })
    expect(brief(series, kept('17:00'))[0]).toEqual([at(5, '10:00'), 0])
    expect(brief(series, kept('11:00'))[0]).toEqual([at(5, '18:00'), 2])
    // With one slot a day it holds the day, wherever it stands.
    expect(brief(makeSeries(), kept('23:00'))[0]).toEqual([at(6, '10:00'), 0])
  })

  it.each([
    { name: 'every day', rule: {} },
    {
      name: 'a weekday at a time of its own',
      rule: { dayVariants: [{ weekday: 2, startMinutes: 1200 }] },
    },
    { name: 'no zone', rule: { timeZone: null } },
  ])('one time a day, $name: a kept occurrence of any hour holds its whole day', ({ rule }) => {
    const series = makeSeries(rule)
    for (const time of ['00:00', '09:59', '14:00', '23:59']) {
      const startAt = new Date(at(6, time))
      const wholeDay = brief(series, { keptStartAts: [startAt] })
      expect(wholeDay).toHaveLength(2)
      expect(brief(series, { keptSlotStarts: [{ startAt, slot: 0 }] })).toEqual(wholeDay)
      expect(brief(series, { keptSlotStarts: [{ startAt, slot: null }] })).toEqual(wholeDay)
    }
  })

  it('makes one slot alone, on one weekday or on all, when the edit names it', () => {
    const series = makeSeries({ slots: [evening] })
    expect(brief(series, { onlySlots: [2] })).toEqual([
      [at(5, '18:00'), 2],
      [at(6, '18:00'), 2],
      [at(7, '18:00'), 2],
    ])
    expect(brief(series, { onlyWeekday: 2, onlySlots: [0] })).toEqual([[at(6, '10:00'), 0]])
  })

  it('makes one occurrence where a spring-forward gap puts two slots on one instant', () => {
    const series = makeSeries({
      timeZone: NY,
      startMinutes: 120,
      slots: [{ slot: 1, startMinutes: 150, durationMin: 30 }],
    })
    const gap: GenerationWindow = {
      from: new Date('2026-03-08T05:00:00.000Z'),
      to: new Date('2026-03-09T04:00:00.000Z'),
    }
    expect(generateSeriesSeeds({ series, window: gap }).map((seed) => seed.seriesSlot)).toEqual([0])
  })
})

describe('plansDayOf', () => {
  const MONDAY = 1
  // Monday evening in New York, Tuesday in UTC.
  const instant = new Date('2026-01-06T02:00:00.000Z')

  it.each([
    ['a daily rule, whatever the day', { freq: 'daily', weekdays: null, timeZone: NY }, true],
    ['a weekly rule on a day it names', { freq: 'weekly', weekdays: [MONDAY], timeZone: NY }, true],
    ['a weekly rule on another day', { freq: 'weekly', weekdays: [2], timeZone: NY }, false],
    ['a weekly rule without days', { freq: 'weekly', weekdays: null, timeZone: NY }, false],
    ['a series without a zone', { freq: 'weekly', weekdays: [2], timeZone: null }, true],
  ] as const)('answers for %s', (_name, { weekdays, ...rule }, expected) => {
    expect(plansDayOf({ ...rule, weekdays: weekdays && [...weekdays] }, instant)).toBe(expected)
  })
})

describe('onStoredSlot', () => {
  const TUESDAY = 2
  const WEDNESDAY = 3
  // A Tuesday, at the time and length of `makeSeries`.
  const row = {
    startAt: new Date('2026-01-06T10:00:00.000Z'),
    endAt: new Date('2026-01-06T11:00:00.000Z'),
    allDay: false,
    seriesSlot: 0,
  }

  it.each([
    ['is on its slot on a day of the rule', [TUESDAY, WEDNESDAY], true],
    ['is not on its slot on a day the rule leaves out', [WEDNESDAY], false],
    ['is not on its slot when a weekly rule names no day', null, false],
  ])('a timed row %s', (_name, weekdays, expected) => {
    expect(onStoredSlot(makeSeries({ freq: 'weekly', weekdays }), row)).toBe(expected)
  })
})

describe('createWindow', () => {
  const now = new Date('2027-03-10T12:00:00.000Z')
  const at = (iso: string, timeZone: string | null = 'UTC') => ({
    startsAt: new Date(iso),
    timeZone,
  })

  it('starts at an anchor earlier today, and still ends where the sliding window does', () => {
    expect(createWindow(now, at('2027-03-10T09:00:00.000Z'))).toEqual({
      from: new Date('2027-03-10T09:00:00.000Z'),
      to: resolveGenerationWindow(now).to,
    })
  })

  it.each([
    ['no anchor', { startsAt: null, timeZone: 'UTC' }],
    ['a later anchor', at('2027-03-10T15:00:00.000Z')],
    ['an anchor of this instant', at('2027-03-10T12:00:00.000Z')],
    ['an anchor on an earlier day', at('2027-03-09T23:59:00.000Z')],
  ])('is the sliding window with %s', (_name, series) => {
    expect(createWindow(now, series)).toEqual(resolveGenerationWindow(now))
  })

  it('reads the day in the series’ own zone, not in UTC', () => {
    // Auckland is UTC+13 here: 11:05Z on the 10th is 00:05 on the 11th.
    const late = new Date('2027-03-10T11:20:00.000Z')
    const today = at('2027-03-10T11:05:00.000Z', 'Pacific/Auckland')
    const yesterday = at('2027-03-10T10:30:00.000Z', 'Pacific/Auckland')

    expect(createWindow(late, today).from).toEqual(today.startsAt)
    expect(createWindow(late, yesterday).from).toEqual(late)
  })

  it('reads a null zone as UTC', () => {
    expect(createWindow(now, at('2027-03-10T00:00:00.000Z', null)).from).toEqual(
      new Date('2027-03-10T00:00:00.000Z'),
    )
  })
})

describe('stampBegun', () => {
  const now = new Date('2027-03-10T12:00:00.000Z')

  it('marks a row that has begun as reminded and leaves a later or untimed one', () => {
    const begun = { startAt: new Date('2027-03-10T11:55:00.000Z') }
    const starting = { startAt: now }
    const later = { startAt: new Date('2027-03-10T12:01:00.000Z') }
    const untimed = { startAt: null }

    expect(stampBegun([begun, starting, later, untimed], now)).toEqual([
      { ...begun, reminderSentAt: now },
      { ...starting, reminderSentAt: now },
      later,
      untimed,
    ])
  })
})
