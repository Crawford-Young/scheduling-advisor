import { describe, expect, it } from 'vitest'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  PACE_TOLERANCE,
  capUseOf,
  computeTargetStatus,
  limitOf,
  limitStatus,
  meets,
  periodOf,
  rollUpGoal,
  rollUpTarget,
  runningLimitOf,
  type StatusEntry,
  type StatusInput,
  type StatusTarget,
  type TargetStatusResult,
} from './status'

// All dates 2027; Jan 3 2027 is a Sunday (design §2.6).

const BASE_TARGET: StatusTarget = {
  kind: 'reach',
  window: 'entry',
  aggregation: 'latest',
  comparator: 'gte',
  value: 10,
  valueHi: null,
  baseline: null,
  startsOn: null,
  dueOn: null,
}

const ONGOING = { startedOn: '2027-01-03', targetDate: null } as const

let sequence = 0
/** An entry logged at noon UTC on its local date (order within a day by `hour`). */
function entry(localDate: string, value: number, hour = 12): StatusEntry {
  sequence += 1
  return {
    value,
    localDate,
    occurredAt: new Date(`${localDate}T${String(hour).padStart(2, '0')}:00:00Z`),
    createdAt: new Date(Date.UTC(2027, 0, 1) + sequence),
  }
}

function status(
  target: Partial<StatusTarget>,
  entries: readonly StatusEntry[],
  today: string,
  extra: Partial<StatusInput> = {},
): TargetStatusResult {
  return computeTargetStatus({
    target: { ...BASE_TARGET, ...target },
    dimension: 'distance',
    goal: ONGOING,
    entries,
    today,
    ...extra,
  })
}

describe('date helpers', () => {
  it.each([
    ['day', '2027-02-18', '2027-02-18', '2027-02-18'],
    ['week', '2027-02-18', '2027-02-14', '2027-02-20'],
    ['week', '2027-02-14', '2027-02-14', '2027-02-20'],
    ['week', '2027-02-20', '2027-02-14', '2027-02-20'],
    // The US DST week: still seven calendar dates, Sunday to Saturday.
    ['week', '2027-03-17', '2027-03-14', '2027-03-20'],
    // A week across a year end.
    ['week', '2027-01-01', '2026-12-27', '2027-01-02'],
    ['month', '2027-02-18', '2027-02-01', '2027-02-28'],
    ['month', '2028-02-10', '2028-02-01', '2028-02-29'],
    ['month', '2027-12-31', '2027-12-01', '2027-12-31'],
  ] as const)('a %s period around %s is %s..%s', (window, date, start, end) => {
    expect(periodOf(window, date)).toEqual({ start, end })
  })

  it('meets with a relative epsilon, inclusive at the bounds', () => {
    // 20 mi typed, stored as km, against a threshold typed in mi.
    expect(meets(20 * 1.609344, 'gte', 32.18688)).toBe(true)
    expect(meets(32.1868799999, 'gte', 32.18688)).toBe(true)
    expect(meets(32.18, 'gte', 32.18688)).toBe(false)
    expect(meets(74, 'lte', 74)).toBe(true)
    expect(meets(74.01, 'lte', 74)).toBe(false)
    expect(meets(70, 'range', 70, 74)).toBe(true)
    expect(meets(74, 'range', 70, 74)).toBe(true)
    expect(meets(74.17, 'range', 70, 74)).toBe(false)
    expect(meets(69.9, 'range', 70, 74)).toBe(false)
  })
})

describe('example A: lose 5 kg (change, entry, latest)', () => {
  const target: Partial<StatusTarget> = {
    kind: 'change',
    comparator: null,
    value: -5,
    baseline: 82,
    startsOn: '2027-01-04',
    dueOn: '2027-04-04',
  }
  const history = [entry('2027-01-11', 81.5), entry('2027-02-01', 80.2), entry('2027-02-14', 79.4)]

  it('is on track on Feb 15 at 52%, against a pace of 79.67', () => {
    const result = status(target, history, '2027-02-15', { dimension: 'mass' })
    expect(result.status).toBe('on_track')
    expect(result.progress).toBeCloseTo(0.52, 10)
    expect(result.current).toBe(79.4)
    expect(result.expected).toBeCloseTo(82 - (5 * 42) / 90, 10)
    expect(result.metOn).toBeNull()
    expect(result.periods.map((p) => p.value)).toEqual([81.5, 80.2, 79.4])
  })

  it('is behind above the pace plus the 0.5 kg tolerance', () => {
    const result = status(target, [entry('2027-02-14', 80.5)], '2027-02-15')
    expect(result.status).toBe('behind')
  })

  it('is met on Mar 20 and stays met after a regain, showing the regain', () => {
    const met = status(target, [...history, entry('2027-03-20', 76.9)], '2027-03-21')
    expect(met).toMatchObject({ status: 'met', progress: 1, metOn: '2027-03-20', current: 76.9 })

    const regained = status(
      target,
      [...history, entry('2027-03-20', 76.9), entry('2027-03-27', 77.6)],
      '2027-03-28',
    )
    expect(regained).toMatchObject({ status: 'met', progress: 1, metOn: '2027-03-20' })
    expect(regained.current).toBe(77.6)
    expect(regained.periods.at(-1)?.value).toBe(77.6)
  })

  it('is missed after the due date, and an entry after it never counts', () => {
    const result = status(target, [...history, entry('2027-04-05', 76)], '2027-04-06')
    expect(result.status).toBe('missed')
    expect(result.current).toBe(79.4)
    expect(result.metOn).toBeNull()
  })

  it('uses the stored baseline, never a re-captured one', () => {
    const result = status(target, [entry('2027-01-05', 90)], '2027-01-06')
    expect(result.progress).toBe(0)
    expect(result.status).toBe('behind')
  })

  it('ignores entries before the span start and after today', () => {
    const result = status(
      target,
      [entry('2027-01-03', 70), entry('2027-02-14', 79.4), entry('2027-02-16', 70)],
      '2027-02-15',
    )
    expect(result.status).toBe('on_track')
    expect(result.periods).toHaveLength(1)
  })

  it('a gain target compares with gte', () => {
    const gain = status(
      { ...target, value: 3, baseline: 60, dueOn: null },
      [entry('2027-01-10', 61), entry('2027-01-20', 63)],
      '2027-01-21',
    )
    expect(gain).toMatchObject({ status: 'met', metOn: '2027-01-20' })
  })
})

describe('example B: weekly running distance >= 30 km (above, week, sum)', () => {
  const target: Partial<StatusTarget> = {
    kind: 'above',
    window: 'week',
    aggregation: 'sum',
    comparator: null,
    value: 30,
  }
  // Six complete weeks Jan 3 - Feb 13: five passes and one 25 km week.
  const pastWeeks = [
    entry('2027-01-04', 31),
    entry('2027-01-11', 30),
    entry('2027-01-18', 25),
    entry('2027-01-25', 33),
    entry('2027-02-01', 30.5),
    entry('2027-02-08', 20),
    entry('2027-02-11', 12),
  ]
  const thisWeek = [entry('2027-02-14', 8), entry('2027-02-16', 10)]

  it('is on track on Thu Feb 18 with 18 of 30 km: 60%, met 5 of the last 6 weeks', () => {
    const result = status(target, [...pastWeeks, ...thisWeek], '2027-02-18')
    expect(result.status).toBe('on_track')
    expect(result.progress).toBeCloseTo(0.6, 10)
    expect(result.current).toBe(18)
    expect(result.expected).toBeCloseTo((30 * 4) / 7, 10)
    expect(result.history).toEqual({ passed: 5, judged: 6 })
    expect(result.periods.at(-2)).toEqual({
      start: '2027-02-07',
      end: '2027-02-13',
      value: 32,
      passed: true,
      partial: false,
    })
    expect(result.periods.at(-1)).toEqual({
      start: '2027-02-14',
      end: '2027-02-20',
      value: 18,
      passed: null,
      partial: true,
    })
  })

  it('a 20 mi target (32.18688 km stored) is on track with 18 km', () => {
    const result = status({ ...target, value: 32.18688 }, thisWeek, '2027-02-18')
    expect(result.status).toBe('on_track')
    expect(result.progress).toBeCloseTo(18 / 32.18688, 10)
  })

  it('is behind on Thursday with 10 km (below 30 x (4/7 - 0.1))', () => {
    const result = status(target, [entry('2027-02-14', 10)], '2027-02-18')
    expect(result.status).toBe('behind')
  })

  it('is never behind on a Sunday morning (f = 0)', () => {
    const result = status(target, pastWeeks, '2027-02-21')
    expect(result.status).toBe('on_track')
    expect(result.progress).toBe(0)
  })

  it('is maintained as soon as the week passes (an early pass)', () => {
    const result = status(target, [entry('2027-02-14', 31)], '2027-02-15')
    expect(result.status).toBe('maintained')
    expect(result.progress).toBe(1)
  })

  it('an empty complete week counts as 0 km and fails', () => {
    const result = status(target, [entry('2027-01-04', 30)], '2027-01-19')
    expect(result.history).toEqual({ passed: 1, judged: 2 })
    expect(result.periods[1]).toMatchObject({ value: 0, passed: false })
  })

  it('a below-sum target fails early once over, and is on track while under', () => {
    const below = { ...target, kind: 'below' as const, value: 10 }
    expect(status(below, [entry('2027-02-14', 11)], '2027-02-15').status).toBe('breached')
    expect(status(below, [entry('2027-02-14', 9)], '2027-02-15').status).toBe('on_track')
  })

  it('the pace tolerance is 10%', () => {
    expect(PACE_TOLERANCE).toBe(0.1)
  })
})

describe('example C: weight range 70-74 kg (range, week, avg)', () => {
  const target: Partial<StatusTarget> = {
    kind: 'range',
    window: 'week',
    aggregation: 'avg',
    comparator: null,
    value: 70,
    valueHi: 74,
  }
  const lastWeek = [entry('2027-02-08', 73.8), entry('2027-02-10', 74.6), entry('2027-02-12', 74.1)]

  it('last week averaged 74.17: breached, and this week is "so far 73.9", not judged', () => {
    const result = status(target, [...lastWeek, entry('2027-02-15', 73.9)], '2027-02-16')
    expect(result.status).toBe('breached')
    expect(result.periods.at(-2)).toMatchObject({ passed: false, partial: false })
    expect(result.periods.at(-2)?.value).toBeCloseTo(74.1667, 3)
    expect(result.periods.at(-1)).toEqual({
      start: '2027-02-14',
      end: '2027-02-20',
      value: 73.9,
      passed: null,
      partial: true,
    })
    expect(result.current).toBe(73.9)
  })

  it('skips empty weeks and reads the pass rate of judged weeks as progress', () => {
    const result = status(
      target,
      [entry('2027-01-26', 72), ...lastWeek, entry('2027-02-15', 73.9)],
      '2027-02-16',
    )
    expect(result.history).toEqual({ passed: 1, judged: 2 })
    expect(result.progress).toBe(0.5)
    expect(result.periods).toHaveLength(3)
  })

  it('is maintained after a judged pass and no_data before any judged week', () => {
    expect(status(target, [entry('2027-02-08', 72)], '2027-02-16').status).toBe('maintained')
    expect(status(target, [entry('2027-02-15', 72)], '2027-02-16').status).toBe('no_data')
  })

  it('a range on a weekly sum fails early once over the top', () => {
    const sumRange = { ...target, aggregation: 'sum' as const, value: 10, valueHi: 20 }
    expect(status(sumRange, [entry('2027-02-14', 21)], '2027-02-16').status).toBe('breached')
    expect(status(sumRange, [entry('2027-02-14', 15)], '2027-02-16').status).toBe('on_track')
    expect(status(sumRange, [], '2027-02-19').status).toBe('behind')
  })
})

describe('example E: sleep at least 7 h (above, entry, latest)', () => {
  const target: Partial<StatusTarget> = {
    kind: 'above',
    window: 'entry',
    aggregation: 'latest',
    comparator: null,
    value: 420,
  }

  it('judges each night as it is logged', () => {
    const night1 = entry('2027-02-01', 400)
    expect(status(target, [night1], '2027-02-02', { dimension: 'duration' })).toMatchObject({
      status: 'breached',
      progress: 0,
      current: 400,
    })
    const both = status(target, [night1, entry('2027-02-02', 435)], '2027-02-02')
    expect(both).toMatchObject({ status: 'maintained', progress: 0.5, current: 435 })
    expect(both.periods.map((p) => p.passed)).toEqual([false, true])
  })

  it('reads the pass rate of the last 10 nights', () => {
    const nights = Array.from({ length: 12 }, (_, i) =>
      entry(`2027-02-${String(i + 1).padStart(2, '0')}`, i < 4 ? 400 : 430),
    )
    expect(status(target, nights, '2027-02-12').progress).toBeCloseTo(0.8, 10)
  })

  it('is no_data with no nights', () => {
    expect(status(target, [], '2027-02-12')).toMatchObject({ status: 'no_data', progress: 0 })
  })

  it('a below and a range entry target judge each entry too', () => {
    expect(
      status({ ...target, kind: 'below' }, [entry('2027-02-01', 400)], '2027-02-02').status,
    ).toBe('maintained')
    expect(
      status(
        { ...target, kind: 'range', value: 400, valueHi: 410 },
        [entry('2027-02-01', 411)],
        '2027-02-02',
      ).status,
    ).toBe('breached')
  })
})

describe('§2 edge cases', () => {
  it('a target starting after today is upcoming', () => {
    expect(status({ startsOn: '2027-03-01' }, [entry('2027-02-10', 99)], '2027-02-15')).toEqual({
      status: 'upcoming',
      progress: 0,
      current: null,
      expected: null,
      paceBound: null,
      metOn: null,
      periods: [],
      history: null,
      unlogged: null,
      skipped: false,
    })
  })

  it('a startsOn before the goal start is allowed, for backfilled history', () => {
    const result = status({ startsOn: '2026-12-01' }, [entry('2026-12-05', 12)], '2027-01-05')
    expect(result).toMatchObject({ status: 'met', metOn: '2026-12-05' })
  })

  it('several entries on one day: latest is the last by occurredAt', () => {
    const result = status(
      { kind: 'above', comparator: null },
      [entry('2027-02-01', 12, 20), entry('2027-02-01', 8, 7)],
      '2027-02-01',
    )
    expect(result.current).toBe(12)
    expect(result.status).toBe('maintained')
  })

  it('ties on occurredAt fall back to createdAt', () => {
    const a = entry('2027-02-01', 5)
    const b = entry('2027-02-01', 15)
    const result = status({ kind: 'above', comparator: null }, [b, a], '2027-02-01')
    expect(result.current).toBe(15)
  })

  it('entries arriving out of order are read in date order', () => {
    const result = status(
      { kind: 'reach', aggregation: 'latest', value: 100 },
      [entry('2027-02-03', 7), entry('2027-02-01', 9), entry('2027-02-02', 8)],
      '2027-02-04',
    )
    expect(result.periods.map((p) => p.value)).toEqual([9, 8, 7])
  })

  it('an entry-window count of a done measure counts only done entries', () => {
    const result = status(
      { kind: 'reach', aggregation: 'count', value: 5 },
      [entry('2027-02-01', 1), entry('2027-02-02', 0), entry('2027-02-03', 1)],
      '2027-02-04',
      { dimension: 'done' },
    )
    expect(result.periods.map((p) => p.value)).toEqual([1, 1, 2])
  })

  it('a bucketed reach past its due date is missed, with no current week', () => {
    const result = status(
      { kind: 'reach', window: 'week', aggregation: 'sum', value: 40, dueOn: '2027-01-16' },
      [entry('2027-01-04', 20), entry('2027-01-11', 30)],
      '2027-02-01',
    )
    expect(result.status).toBe('missed')
    expect(result.periods.every((p) => !p.partial)).toBe(true)
  })

  it('an upcoming weekly max with no entries yet has no current value', () => {
    const result = status(
      { kind: 'above', window: 'week', aggregation: 'max', comparator: null, value: 10 },
      [],
      '2027-02-18',
      { goal: { startedOn: '2027-02-17', targetDate: null } },
    )
    expect(result).toMatchObject({ status: 'upcoming', current: null, periods: [] })
  })

  it('a done measure with sum reads as count, and count skips Not done and 0 entries', () => {
    const doneEntries = [entry('2027-02-14', 1), entry('2027-02-15', 0), entry('2027-02-16', 1)]
    const weekly = {
      kind: 'above' as const,
      window: 'week' as const,
      comparator: null,
      value: 2,
    }
    const viaSum = status({ ...weekly, aggregation: 'sum' }, doneEntries, '2027-02-17', {
      dimension: 'done',
    })
    const viaCount = status({ ...weekly, aggregation: 'count' }, doneEntries, '2027-02-17', {
      dimension: 'done',
    })
    expect(viaSum.current).toBe(2)
    expect(viaCount.current).toBe(2)
    expect(viaCount.status).toBe('maintained')
    // On any other measure a logged 0 means nothing happened.
    const plainCount = status({ ...weekly, aggregation: 'count' }, doneEntries, '2027-02-17')
    expect(plainCount.current).toBe(2)
  })

  it('a partial leading week is shown but never judged; the target is upcoming until a whole week', () => {
    const target = {
      kind: 'above' as const,
      window: 'week' as const,
      aggregation: 'sum' as const,
      comparator: null,
      value: 30,
    }
    const goal = { startedOn: '2027-02-17', targetDate: null }
    const early = status(target, [entry('2027-02-17', 5)], '2027-02-18', { goal })
    expect(early.status).toBe('upcoming')
    expect(early.periods).toEqual([
      { start: '2027-02-14', end: '2027-02-20', value: 5, passed: null, partial: true },
    ])
    const later = status(target, [entry('2027-02-17', 5), entry('2027-02-22', 31)], '2027-02-28', {
      goal,
    })
    expect(later.history).toEqual({ passed: 1, judged: 1 })
    expect(later.periods[0]).toMatchObject({ start: '2027-02-14', passed: null, partial: true })
  })

  it('a week straddling the US DST change buckets all seven dates together', () => {
    const result = status(
      { kind: 'above', window: 'week', aggregation: 'sum', comparator: null, value: 30 },
      [entry('2027-03-14', 15, 1), entry('2027-03-20', 15, 23)],
      '2027-03-21',
    )
    expect(result.periods.at(-2)).toMatchObject({
      start: '2027-03-14',
      end: '2027-03-20',
      value: 30,
      passed: true,
    })
  })

  it('"today" comes from the zone: one instant, three zones, three readings', () => {
    const instant = new Date('2027-02-14T06:00:00Z')
    const target = {
      kind: 'above' as const,
      window: 'week' as const,
      aggregation: 'sum' as const,
      comparator: null,
      value: 30,
    }
    const entries = [entry('2027-02-07', 32)]
    const byZone = Object.fromEntries(
      ['Pacific/Auckland', 'America/Los_Angeles', 'UTC'].map((zone) => {
        const today = localDateKey(instant, zone)
        return [zone, { today, status: status(target, entries, today).status }]
      }),
    )
    expect(byZone).toEqual({
      'Pacific/Auckland': { today: '2027-02-14', status: 'on_track' },
      // Still Saturday in Los Angeles: this week already passed early.
      'America/Los_Angeles': { today: '2027-02-13', status: 'maintained' },
      UTC: { today: '2027-02-14', status: 'on_track' },
    })
  })

  it('a monthly and a daily window bucket by calendar month and by date', () => {
    const monthly = status(
      { kind: 'above', window: 'month', aggregation: 'sum', comparator: null, value: 100 },
      [entry('2027-01-10', 60), entry('2027-01-31', 50), entry('2027-02-03', 20)],
      '2027-02-15',
      // January is judged only when the span starts on or before Jan 1.
      { goal: { startedOn: '2027-01-01', targetDate: null } },
    )
    expect(monthly.history).toEqual({ passed: 1, judged: 1 })
    expect(monthly.periods.at(-1)).toMatchObject({ start: '2027-02-01', end: '2027-02-28' })
    expect(monthly.expected).toBeCloseTo((100 * 14) / 28, 10)

    const daily = status(
      { kind: 'below', window: 'day', aggregation: 'max', comparator: null, value: 5 },
      [entry('2027-02-01', 4), entry('2027-02-02', 6)],
      '2027-02-03',
    )
    expect(daily.history).toEqual({ passed: 1, judged: 2 })
    // An accumulating target headlines its current period: today is not over yet.
    expect(daily.status).toBe('on_track')
  })

  it('min decides early both ways; avg and latest never do', () => {
    const minAbove = {
      kind: 'above' as const,
      window: 'week' as const,
      aggregation: 'min' as const,
    }
    expect(
      status({ ...minAbove, comparator: null }, [entry('2027-02-14', 9)], '2027-02-15').status,
    ).toBe('breached')
    expect(
      status({ ...minAbove, comparator: null }, [entry('2027-02-14', 11)], '2027-02-15').status,
    ).toBe('on_track')
    const minBelow = { ...minAbove, kind: 'below' as const, comparator: null }
    expect(status(minBelow, [entry('2027-02-14', 9)], '2027-02-15').status).toBe('maintained')
    expect(status(minBelow, [], '2027-02-15').status).toBe('on_track')
    const minRange = { ...minAbove, kind: 'range' as const, comparator: null, valueHi: 20 }
    expect(status(minRange, [entry('2027-02-14', 9)], '2027-02-15').status).toBe('breached')
    const latestWeek = { ...minAbove, aggregation: 'latest' as const, comparator: null }
    expect(status(latestWeek, [entry('2027-02-14', 50)], '2027-02-15').status).toBe('no_data')
  })

  it('max rises: an above-max week passes early', () => {
    const result = status(
      { kind: 'above', window: 'week', aggregation: 'max', comparator: null, value: 10 },
      [entry('2027-02-14', 4), entry('2027-02-15', 12)],
      '2027-02-16',
    )
    expect(result.status).toBe('maintained')
  })

  it("a maintain target past its milestone goal's date headlines its last judged period", () => {
    const result = status(
      { kind: 'above', window: 'week', aggregation: 'sum', comparator: null, value: 30 },
      [entry('2027-01-04', 31), entry('2027-01-11', 10)],
      '2027-02-16',
      { goal: { startedOn: '2027-01-03', targetDate: '2027-01-20' } },
    )
    expect(result.status).toBe('breached')
    expect(result.history).toEqual({ passed: 1, judged: 2 })
    expect(result.periods.every((p) => !p.partial)).toBe(true)
  })

  it('a maintain target with no entries at all and a sum skips nothing: zero weeks fail', () => {
    const result = status(
      { kind: 'above', window: 'week', aggregation: 'sum', comparator: null, value: 1 },
      [],
      '2027-01-12',
    )
    expect(result.history).toEqual({ passed: 0, judged: 1 })
  })
})

describe('reach targets', () => {
  it('longest run by Mar 21 (example D): on track at 69%', () => {
    const result = status(
      { kind: 'reach', aggregation: 'max', value: 32, dueOn: '2027-03-21' },
      [entry('2027-01-05', 6), entry('2027-02-20', 24), entry('2027-02-27', 18)],
      '2027-03-01',
    )
    expect(result.status).toBe('on_track')
    expect(result.current).toBe(24)
    expect(result.expected).toBeCloseTo(6 + (26 * 57) / 77, 10)
    expect(result.progress).toBeCloseTo(18 / 26, 10)
  })

  it('a running sum reaches its total', () => {
    const result = status(
      { kind: 'reach', aggregation: 'sum', value: 100 },
      [entry('2027-01-05', 40), entry('2027-01-09', 40), entry('2027-01-12', 30)],
      '2027-01-15',
    )
    expect(result).toMatchObject({ status: 'met', metOn: '2027-01-12', current: 110 })
  })

  it.each([
    ['min', [5, 3, 4], 3],
    ['avg', [5, 3, 4], 4],
    ['count', [5, 3, 4], 3],
  ] as const)('an entry-window %s runs over the entries', (aggregation, values, current) => {
    const result = status(
      { kind: 'reach', aggregation, comparator: 'lte', value: 0 },
      values.map((v, i) => entry(`2027-01-0${i + 4}`, v)),
      '2027-01-10',
    )
    expect(result.current).toBe(current)
  })

  it('with no due date: on track while no worse than the start, else behind', () => {
    const target = { kind: 'reach' as const, value: 20 }
    expect(
      status(target, [entry('2027-01-04', 10), entry('2027-01-05', 12)], '2027-01-06').status,
    ).toBe('on_track')
    expect(
      status(target, [entry('2027-01-04', 10), entry('2027-01-05', 8)], '2027-01-06').status,
    ).toBe('behind')
    const lower = { kind: 'reach' as const, comparator: 'lte' as const, value: 5 }
    expect(
      status(lower, [entry('2027-01-04', 10), entry('2027-01-05', 9)], '2027-01-06').status,
    ).toBe('on_track')
  })

  it('a stored reach baseline wins over the first point; T = B reads 0 progress', () => {
    const result = status(
      { kind: 'reach', value: 10, baseline: 10 },
      [entry('2027-01-04', 9)],
      '2027-01-06',
    )
    expect(result).toMatchObject({ status: 'behind', progress: 0 })
  })

  it('no entries is no_data; a lte pace compares downward', () => {
    expect(status({ kind: 'reach' }, [], '2027-01-06').status).toBe('no_data')
    const lte = status(
      { kind: 'reach', comparator: 'lte', value: 70, baseline: 80, dueOn: '2027-01-13' },
      [entry('2027-01-07', 79)],
      '2027-01-08',
    )
    expect(lte.status).toBe('behind')
  })

  it('a bucketed reach counts complete weeks and an early-passing current week', () => {
    const target = {
      kind: 'reach' as const,
      window: 'week' as const,
      aggregation: 'sum' as const,
      value: 40,
    }
    const notYet = status(target, [entry('2027-01-04', 20), entry('2027-01-11', 30)], '2027-01-12')
    expect(notYet).toMatchObject({ status: 'on_track', current: 20, metOn: null })
    expect(notYet.periods.at(-1)).toMatchObject({ value: 30, partial: true, passed: null })
    const early = status(target, [entry('2027-01-04', 20), entry('2027-01-11', 41)], '2027-01-12')
    expect(early).toMatchObject({ status: 'met', metOn: '2027-01-12', current: 41 })
    // A latest-per-week reach never counts the unfinished week.
    const latest = status(
      { ...target, aggregation: 'latest' },
      [entry('2027-01-11', 41)],
      '2027-01-12',
    )
    expect(latest.status).toBe('no_data')
    // Empty avg weeks are skipped.
    const avg = status({ ...target, aggregation: 'avg' }, [entry('2027-01-04', 50)], '2027-01-26')
    expect(avg).toMatchObject({ status: 'met', metOn: '2027-01-09' })
  })

  it('a weekly min can pass early downward; a rising lte and an empty week never do', () => {
    const minLte = { kind: 'reach' as const, window: 'week' as const, aggregation: 'min' as const }
    const early = status(
      { ...minLte, comparator: 'lte', value: 5 },
      [entry('2027-01-11', 4)],
      '2027-01-12',
    )
    expect(early).toMatchObject({ status: 'met', metOn: '2027-01-12' })
    const sumLte = status(
      { ...minLte, aggregation: 'sum', comparator: 'lte', value: 50 },
      [entry('2027-01-04', 60), entry('2027-01-11', 1)],
      '2027-01-12',
    )
    expect(sumLte).toMatchObject({ status: 'on_track', metOn: null })
    const emptyMax = status(
      { ...minLte, aggregation: 'max', comparator: 'gte', value: 5 },
      [entry('2027-01-04', 3)],
      '2027-01-12',
    )
    expect(emptyMax.periods).toHaveLength(1)
  })

  it('a checkpoint is a dated reach', () => {
    const result = status(
      { kind: 'checkpoint', aggregation: 'max', value: 10, dueOn: '2027-01-31' },
      [entry('2027-01-24', 10.5)],
      '2027-03-01',
    )
    expect(result).toMatchObject({ status: 'met', progress: 1, metOn: '2027-01-24' })
  })
})

describe('a checkpoint is judged exactly as a reach with the same due date (design §2.3)', () => {
  // §2.3: "a reach that must have dueOn". So the due-cut final period of an
  // "at most" checkpoint follows the reach rules: it can fail, and it can meet
  // only when the span held no whole period (#229). Due Wed Jan 20 2027.
  const atMost = {
    window: 'week' as const,
    aggregation: 'sum' as const,
    comparator: 'lte' as const,
    value: 600,
    dueOn: '2027-01-20',
  }
  const both = (
    extra: Partial<StatusTarget>,
    entries: readonly StatusEntry[],
    today: string,
  ): { checkpoint: TargetStatusResult; reach: TargetStatusResult } => ({
    checkpoint: status({ ...atMost, ...extra, kind: 'checkpoint' }, entries, today),
    reach: status({ ...atMost, ...extra, kind: 'reach' }, entries, today),
  })

  it('a pass in the due-cut week does not meet it when a whole week failed', () => {
    const entries = [entry('2027-01-05', 700), entry('2027-01-12', 650), entry('2027-01-19', 200)]
    const { checkpoint, reach } = both({}, entries, '2027-01-25')
    expect(checkpoint).toMatchObject({ status: 'missed', metOn: null })
    expect(checkpoint.periods.at(-1)).toMatchObject({
      start: '2027-01-17',
      end: '2027-01-20',
      passed: null,
      partial: true,
    })
    expect(checkpoint).toEqual(reach)
  })

  it('a whole week under the limit meets it, as on a reach', () => {
    const entries = [entry('2027-01-05', 100), entry('2027-01-19', 200)]
    const { checkpoint, reach } = both({}, entries, '2027-01-25')
    expect(checkpoint).toMatchObject({ status: 'met', progress: 1 })
    expect(checkpoint).toEqual(reach)
  })

  it('the due-cut week can meet it only when the span held no whole week (#229)', () => {
    // Starts Mon Jan 18: the span is Jan 18-20, inside one week.
    const cut = { startsOn: '2027-01-18' }
    const under = both(cut, [entry('2027-01-19', 200)], '2027-01-25')
    expect(under.checkpoint).toMatchObject({ status: 'met', progress: 1 })
    expect(under.checkpoint).toEqual(under.reach)
    // Before the due date is over, nothing is met yet.
    const early = both(cut, [entry('2027-01-19', 200)], '2027-01-20')
    expect(early.checkpoint.status).not.toBe('met')
    expect(early.checkpoint).toEqual(early.reach)
    const over = both(cut, [entry('2027-01-19', 700)], '2027-01-25')
    expect(over.checkpoint).toMatchObject({ status: 'missed', metOn: null })
    expect(over.checkpoint).toEqual(over.reach)
  })
})

describe('bucketed achievement periods cut by the due date or the start', () => {
  const weeklySum = {
    kind: 'reach' as const,
    window: 'week' as const,
    aggregation: 'sum' as const,
    value: 30,
  }
  const monthlySum = { ...weeklySum, window: 'month' as const, value: 100 }

  // Wed Feb 17 2027 sits inside the week Feb 14-20; Sat Feb 20 inside February.
  it.each([
    ['week, early pass, day before due', weeklySum, '2027-02-17', 35, '2027-02-16', 'met'],
    ['week, early pass, on the due date', weeklySum, '2027-02-17', 35, '2027-02-17', 'met'],
    ['week, met, the day after due', weeklySum, '2027-02-17', 35, '2027-02-18', 'met'],
    ['week, met, weeks after due', weeklySum, '2027-02-17', 35, '2027-03-15', 'met'],
    ['week, short, the day after due', weeklySum, '2027-02-17', 20, '2027-02-18', 'missed'],
    ['month, met, the day after due', monthlySum, '2027-02-20', 120, '2027-02-21', 'met'],
    ['month, short, after due', monthlySum, '2027-02-20', 90, '2027-03-02', 'missed'],
    [
      'change, met, after due',
      { ...weeklySum, kind: 'change' as const, baseline: 0, comparator: null },
      '2027-02-17',
      35,
      '2027-02-18',
      'met',
    ],
  ] as const)(
    'met is sticky past a mid-period due date: %s',
    (_, target, dueOn, km, today, want) => {
      const result = status(
        { ...target, dueOn },
        [entry('2027-02-03', 1), entry('2027-02-15', km)],
        today,
      )
      expect(result.status).toBe(want)
    },
  )

  it('judges the period holding the due date up to the due date, once it has passed', () => {
    const target = { ...weeklySum, aggregation: 'latest' as const, dueOn: '2027-02-17' }
    const entries = [entry('2027-02-15', 35), entry('2027-02-18', 5)]
    // A latest-per-week reading never decides early: the week is still open.
    expect(status(target, entries, '2027-02-16').status).toBe('no_data')
    const after = status(target, entries, '2027-02-19')
    expect(after).toMatchObject({ status: 'met', metOn: '2027-02-17', current: 35 })
    expect(after.periods.at(-1)).toEqual({
      start: '2027-02-14',
      end: '2027-02-17',
      value: 35,
      passed: true,
      partial: false,
    })
  })

  // The goal starts Wed Feb 17: its first week (Feb 14-20) is a leading partial one.
  it.each([
    ['an early pass in the open leading week', [35], '2027-02-19', 'met', '2027-02-19'],
    ['a closed leading week that passed', [35], '2027-02-22', 'met', '2027-02-20'],
    ['a short open leading week', [20], '2027-02-19', 'no_data', null],
    ['a short closed leading week', [20], '2027-02-22', 'on_track', null],
  ] as const)('a leading partial period counts: %s', (_, values, today, want, metOn) => {
    const goal = { startedOn: '2027-02-17', targetDate: null }
    const entries = values.map((v) => entry('2027-02-18', v))
    const result = status(weeklySum, entries, today, { goal })
    expect(result).toMatchObject({ status: want, metOn })
    expect(result.periods[0]).toMatchObject({ start: '2027-02-14', value: values[0] })
  })

  it('a leading partial month counts entries on and after the start only', () => {
    const goal = { startedOn: '2027-02-10', targetDate: null }
    const entries = [entry('2027-02-05', 500), entry('2027-02-12', 60), entry('2027-02-13', 50)]
    const result = status(monthlySum, entries, '2027-02-14', { goal })
    expect(result).toMatchObject({ status: 'met', metOn: '2027-02-14', current: 110 })
  })

  it('a start and due date in one partial week bucket just those days', () => {
    const goal = { startedOn: '2027-02-16', targetDate: null }
    const result = status(
      { ...weeklySum, dueOn: '2027-02-18' },
      [entry('2027-02-15', 50), entry('2027-02-17', 10), entry('2027-02-19', 50)],
      '2027-02-25',
      { goal },
    )
    expect(result).toMatchObject({ status: 'missed', current: 10 })
    expect(result.periods).toEqual([
      { start: '2027-02-14', end: '2027-02-18', value: 10, passed: false, partial: false },
    ])
  })

  it.each([
    ['behind the target', 5, 'behind'],
    ['within the tolerance of it', 28, 'on_track'],
  ] as const)(
    'a due date equal to the start reads the target as the pace line, never NaN: %s',
    (_, km, want) => {
      const result = status(
        { kind: 'reach', value: 30, baseline: 0, dueOn: '2027-02-17' },
        [entry('2027-02-17', km)],
        '2027-02-17',
        { goal: { startedOn: '2027-02-17', targetDate: null } },
      )
      expect(result.expected).toBe(30)
      expect(result.status).toBe(want)
    },
  )
})

describe('a truncated period never meets a lenient target', () => {
  // A rising aggregation judged lte, or a falling one judged gte, is met more
  // easily by fewer days, so a cut-short period may fail but never meet.
  // Fri Feb 19 2027 starts the goal inside the week Feb 14-20.
  const midWeek = { goal: { startedOn: '2027-02-19', targetDate: null } }
  const weekly = { kind: 'reach' as const, window: 'week' as const, comparator: 'lte' as const }

  it.each([
    ['sum lte', { ...weekly, aggregation: 'sum' as const, value: 600 }, [200, 200]],
    ['count lte', { ...weekly, aggregation: 'count' as const, value: 3 }, [1, 1]],
    ['max lte', { ...weekly, aggregation: 'max' as const, value: 5 }, [4, 2]],
    [
      'min gte',
      { ...weekly, aggregation: 'min' as const, comparator: 'gte' as const, value: 5 },
      [6, 7],
    ],
    [
      'change on a sum, downward',
      { ...weekly, kind: 'change' as const, aggregation: 'sum' as const, baseline: 20, value: -5 },
      [3],
    ],
  ] as const)('a leading partial week is shown but not judged: %s', (_, target, values) => {
    const entries = values.map((v, i) => entry(`2027-02-${19 + i}`, v))
    for (const today of ['2027-02-20', '2027-02-21', '2027-02-25']) {
      const result = status(target, entries, today, midWeek)
      expect(result).toMatchObject({ status: 'no_data', metOn: null })
      expect(result.periods[0]).toMatchObject({ start: '2027-02-14', passed: null, partial: true })
    }
  })

  it('a leading partial week that already violates is judged as failed', () => {
    const result = status(
      { ...weekly, aggregation: 'sum', value: 600 },
      [entry('2027-02-19', 700)],
      '2027-02-22',
      midWeek,
    )
    expect(result).toMatchObject({ status: 'on_track', metOn: null, current: 700 })
    expect(result.periods[0]).toEqual({
      start: '2027-02-14',
      end: '2027-02-20',
      value: 700,
      passed: false,
      partial: false,
    })
  })

  it('a whole week after the leading one is judged and can meet', () => {
    const entries = [entry('2027-02-19', 200), entry('2027-02-23', 500)]
    const result = status(
      { ...weekly, aggregation: 'sum', value: 600 },
      entries,
      '2027-02-28',
      midWeek,
    )
    expect(result).toMatchObject({ status: 'met', metOn: '2027-02-27', current: 500 })
    // The leading week, the judged whole week, then the open current week.
    expect(result.periods.map((p) => p.passed)).toEqual([null, true, null])
  })

  it('a period cut short by the due date can only fail', () => {
    const target = { ...weekly, aggregation: 'sum' as const, value: 600, dueOn: '2027-02-24' }
    const goal = { goal: { startedOn: '2027-02-14', targetDate: null } }
    const under = status(
      target,
      [entry('2027-02-15', 700), entry('2027-02-22', 100)],
      '2027-03-01',
      goal,
    )
    expect(under).toMatchObject({ status: 'missed', metOn: null, current: 700 })
    expect(under.periods.at(-1)).toMatchObject({
      start: '2027-02-21',
      end: '2027-02-24',
      passed: null,
      partial: true,
    })
    const over = status(
      target,
      [entry('2027-02-15', 700), entry('2027-02-22', 650)],
      '2027-03-01',
      goal,
    )
    expect(over).toMatchObject({ status: 'missed', metOn: null, current: 650 })
    expect(over.periods.at(-1)).toMatchObject({ end: '2027-02-24', passed: false, partial: false })
  })

  it('a monthly sum lte started mid-month is not met by the leading month', () => {
    const result = status(
      { ...weekly, window: 'month', aggregation: 'sum', value: 100 },
      [entry('2027-02-25', 10)],
      '2027-03-02',
      { goal: { startedOn: '2027-02-24', targetDate: null } },
    )
    expect(result).toMatchObject({ status: 'no_data', metOn: null })
  })

  it('a strict direction still counts a truncated period both ways', () => {
    const result = status(
      { ...weekly, aggregation: 'sum', comparator: 'gte', value: 300 },
      [entry('2027-02-19', 200), entry('2027-02-20', 200)],
      '2027-02-21',
      midWeek,
    )
    expect(result).toMatchObject({ status: 'met', metOn: '2027-02-20' })
  })
})

describe('an empty period can only fail (#229)', () => {
  // Owner ruling: a whole period with nothing logged is no data, not a pass of
  // an "at most" (or other lenient) target. Logging a 0 counts. A strict
  // target's empty period still fails, as before. Jan 3 2027 is a Sunday.
  const atMostNone = {
    kind: 'below' as const,
    window: 'week' as const,
    aggregation: 'sum' as const,
    comparator: null,
    value: 0,
  }
  // A maintain target takes no due date of its own: a milestone goal's ends its span.
  const endsJan9 = { goal: { startedOn: '2027-01-03', targetDate: '2027-01-09' } }

  it('an empty whole week of an at-most-0 sum is not judged and is flagged unlogged', () => {
    const result = status(atMostNone, [], '2027-01-12', endsJan9)
    expect(result).toMatchObject({
      status: 'no_data',
      unlogged: { start: '2027-01-03', end: '2027-01-09' },
      metOn: null,
    })
    expect(result.history).toEqual({ passed: 0, judged: 0 })
    expect(result.periods).toEqual([])
  })

  it('logging a 0 counts: the week is judged and met', () => {
    const result = status(atMostNone, [entry('2027-01-05', 0)], '2027-01-12', endsJan9)
    expect(result).toMatchObject({ status: 'maintained', unlogged: null })
    expect(result.history).toEqual({ passed: 1, judged: 1 })
    expect(result.periods).toEqual([
      { start: '2027-01-03', end: '2027-01-09', value: 0, passed: true, partial: false },
    ])
  })

  it('an empty week between logged ones is skipped; only the latest whole one is flagged', () => {
    const entries = [entry('2027-01-04', 0), entry('2027-01-18', 1)]
    const result = status(atMostNone, entries, '2027-01-25')
    expect(result.history).toEqual({ passed: 1, judged: 2 })
    expect(result.unlogged).toBeNull()
    expect(result.periods.map((p) => p.start)).toEqual(['2027-01-03', '2027-01-17', '2027-01-24'])
    const lastEmpty = status(atMostNone, [entry('2027-01-04', 0)], '2027-01-18')
    expect(lastEmpty).toMatchObject({
      unlogged: { start: '2027-01-10', end: '2027-01-16' },
      history: { passed: 1, judged: 1 },
    })
  })

  it.each([
    [
      'a daily count at most 2',
      { window: 'day' as const, aggregation: 'count' as const },
      2,
      '2027-01-31',
    ],
    ['a monthly sum at most 3', { window: 'month' as const }, 3, '2027-01-01'],
  ] as const)('%s: an empty whole period is no data', (_, shape, value, start) => {
    const goal = { goal: { startedOn: '2027-01-01', targetDate: '2027-01-31' } }
    const result = status({ ...atMostNone, ...shape, value }, [], '2027-02-02', goal)
    expect(result).toMatchObject({ status: 'no_data', unlogged: { start, end: '2027-01-31' } })
  })

  it('a weekly avg at least 30 never fails an empty week: it has no value, so it is skipped', () => {
    // Only sum and count read 0 for an empty period (#238 ruling).
    const avgAtLeast = {
      kind: 'above' as const,
      window: 'week' as const,
      aggregation: 'avg' as const,
    }
    const entries = [entry('2027-01-04', 35), entry('2027-01-18', 32)]
    const result = status({ ...avgAtLeast, value: 30 }, entries, '2027-01-25')
    expect(result).toMatchObject({
      status: 'maintained',
      history: { passed: 2, judged: 2 },
      unlogged: null,
      skipped: true,
    })
    expect(result.periods.map((p) => [p.start, p.passed])).toEqual([
      ['2027-01-03', true],
      ['2027-01-17', true],
    ])
    // With nothing logged at all there is no data, never a breach.
    const empty = status({ ...avgAtLeast, value: 30 }, [], '2027-01-12', endsJan9)
    expect(empty).toMatchObject({ status: 'no_data', unlogged: null, periods: [] })
  })

  it('a strict above-sum target still fails an empty week, and is not flagged', () => {
    const result = status({ ...atMostNone, kind: 'above', value: 30 }, [], '2027-01-12', endsJan9)
    expect(result).toMatchObject({ status: 'breached', unlogged: null })
    expect(result.periods[0]).toMatchObject({ value: 0, passed: false })
  })

  it('a range on a sum fails an empty week below its low end, but not one with a 0 low end', () => {
    const range = { ...atMostNone, kind: 'range' as const, valueHi: 20 }
    expect(status({ ...range, value: 10 }, [], '2027-01-12', endsJan9)).toMatchObject({
      status: 'breached',
      unlogged: null,
    })
    expect(status({ ...range, value: 0 }, [], '2027-01-12', endsJan9)).toMatchObject({
      status: 'no_data',
      unlogged: { start: '2027-01-03', end: '2027-01-09' },
    })
  })

  it('an empty whole week never meets an at-most reach; a logged 0 does', () => {
    const reach = {
      kind: 'reach' as const,
      window: 'week' as const,
      aggregation: 'sum' as const,
      comparator: 'lte' as const,
      value: 0,
    }
    const empty = status(reach, [], '2027-01-12')
    expect(empty).toMatchObject({
      status: 'no_data',
      metOn: null,
      unlogged: { start: '2027-01-03', end: '2027-01-09' },
    })
    expect(empty.periods.map((p) => p.partial)).toEqual([true])
    const logged = status(reach, [entry('2027-01-06', 0)], '2027-01-12')
    expect(logged).toMatchObject({ status: 'met', metOn: '2027-01-09', unlogged: null })
  })

  it('a strict reach still shows an empty week as a failed one', () => {
    const result = status(
      { kind: 'reach', window: 'week', aggregation: 'sum', value: 30 },
      [],
      '2027-01-12',
    )
    expect(result).toMatchObject({ unlogged: null, current: 0 })
    expect(result.periods[0]).toMatchObject({ value: 0, passed: false, partial: false })
  })
})

describe('an entry-window lenient target is met only once its span is over (#229)', () => {
  // A running total judged "at most" rises with every entry, so it would be
  // met by the first one: it can fail early but meets only at the due date.
  const runningAtMost = {
    kind: 'reach' as const,
    aggregation: 'sum' as const,
    comparator: 'lte' as const,
    value: 100,
  }

  it.each([
    ['sum lte', runningAtMost, 10],
    ['count lte', { ...runningAtMost, aggregation: 'count' as const, value: 3 }, 1],
    ['max lte', { ...runningAtMost, aggregation: 'max' as const, value: 5 }, 4],
    [
      'min gte',
      { ...runningAtMost, aggregation: 'min' as const, comparator: 'gte' as const, value: 5 },
      6,
    ],
    [
      'change down on a sum',
      { ...runningAtMost, kind: 'change' as const, comparator: null, baseline: 20, value: -5 },
      3,
    ],
  ] as const)('%s is not met on its first entry', (_, target, value) => {
    const result = status(target, [entry('2027-01-04', value)], '2027-01-05')
    expect(result).toMatchObject({ status: 'on_track', metOn: null, current: value })
    expect(result.periods[0]).toMatchObject({ passed: null })
  })

  it('fails as soon as it goes over, before any due date', () => {
    const result = status(
      runningAtMost,
      [entry('2027-01-04', 60), entry('2027-01-08', 50)],
      '2027-01-10',
    )
    expect(result).toMatchObject({ status: 'missed', metOn: null, current: 110 })
    expect(result.periods.map((p) => p.passed)).toEqual([null, false])
  })

  it('with a due date: paced before it, met on it when under the limit', () => {
    const dated = { ...runningAtMost, dueOn: '2027-01-31' }
    const entries = [entry('2027-01-04', 10), entry('2027-01-08', 10)]
    const before = status(dated, entries, '2027-01-10')
    expect(before).toMatchObject({ status: 'on_track', metOn: null, current: 20 })
    expect(before.expected).toBeCloseTo(10 + (90 * 7) / 28, 10)
    const after = status(dated, entries, '2027-02-01')
    expect(after).toMatchObject({ status: 'met', metOn: '2027-01-31', progress: 1 })
    expect(after.periods.map((p) => p.passed)).toEqual([null, true])
  })

  it('a strict running total is still met on the entry that reaches it', () => {
    const result = status(
      { ...runningAtMost, comparator: 'gte', value: 15 },
      [entry('2027-01-04', 10), entry('2027-01-08', 10)],
      '2027-01-10',
    )
    expect(result).toMatchObject({ status: 'met', metOn: '2027-01-08' })
  })
})

describe('runningLimitOf names a lenient entry-window achievement target (#238)', () => {
  it.each([
    ['a running total at most', { aggregation: 'sum', comparator: 'lte' }, 'ceiling'],
    ['a highest at most', { aggregation: 'max', comparator: 'lte' }, 'ceiling'],
    ['a lowest at least', { aggregation: 'min', comparator: 'gte' }, 'floor'],
    [
      'a change up judged by its lowest',
      { kind: 'change', aggregation: 'min', comparator: null, value: 5, baseline: 60 },
      'floor',
    ],
    ['a running total at least (strict)', { aggregation: 'sum', comparator: 'gte' }, null],
    ['a latest reading (no direction)', { aggregation: 'latest', comparator: 'lte' }, null],
    ['a weekly total', { window: 'week', aggregation: 'sum', comparator: 'lte' }, null],
    ['a maintain target', { kind: 'below', aggregation: 'sum', comparator: null }, null],
  ] as const)('%s', (_name, fields, expected) => {
    expect(runningLimitOf({ ...BASE_TARGET, ...fields })).toBe(expected)
  })
})

describe('limitOf names every target with a cap or floor (#238)', () => {
  it.each([
    ['a running total at most', { aggregation: 'sum', comparator: 'lte' }, 'ceiling'],
    ['a lowest at least', { aggregation: 'min', comparator: 'gte' }, 'floor'],
    ['a weekly total at most', { kind: 'below', window: 'week', aggregation: 'sum' }, 'ceiling'],
    [
      'a monthly count at most',
      { kind: 'below', window: 'month', aggregation: 'count' },
      'ceiling',
    ],
    ['a daily highest at most', { kind: 'below', window: 'day', aggregation: 'max' }, 'ceiling'],
    [
      'a weekly total reached at most',
      { window: 'week', aggregation: 'sum', comparator: 'lte' },
      'ceiling',
    ],
    [
      'a weekly total brought down',
      { kind: 'change', window: 'week', aggregation: 'sum', value: -5, baseline: 20 },
      'ceiling',
    ],
    // Not a cap used up: these can fall back, or ask for at least.
    ['a weekly average at most', { kind: 'below', window: 'week', aggregation: 'avg' }, null],
    ['a weekly lowest at most', { kind: 'below', window: 'week', aggregation: 'min' }, null],
    ['each entry at most', { kind: 'below', window: 'entry', aggregation: 'latest' }, null],
    ['a weekly total at least', { kind: 'above', window: 'week', aggregation: 'sum' }, null],
    [
      'a weekly total reached at least',
      { window: 'week', aggregation: 'sum', comparator: 'gte' },
      null,
    ],
    ['a weekly lowest at least', { window: 'week', aggregation: 'min', comparator: 'gte' }, null],
  ] as const)('%s', (_name, fields, expected) => {
    expect(limitOf({ ...BASE_TARGET, ...fields })).toBe(expected)
  })
})

describe('a cap is judged by the share of it used (#238)', () => {
  const TODAY = '2027-01-12'
  const judge = (
    fields: Partial<StatusTarget>,
    entries: readonly StatusEntry[],
    today = TODAY,
    goal: StatusInput['goal'] = ONGOING,
  ): {
    readonly result: TargetStatusResult
    readonly use: ReturnType<typeof capUseOf>
    readonly shown: TargetStatusResult['status']
  } => {
    const input = {
      target: { ...BASE_TARGET, ...fields },
      dimension: 'count',
      goal,
      entries,
      today,
    } as const
    const result = computeTargetStatus(input)
    return { result, use: capUseOf(input, result), shown: limitStatus(input, result) }
  }
  const running = {
    kind: 'reach',
    aggregation: 'sum',
    comparator: 'lte',
    value: 100,
    dueOn: '2027-02-28',
  } as const
  const weekly = { kind: 'below', window: 'week', aggregation: 'sum', value: 3 } as const
  const reachedWeekly = {
    window: 'week',
    aggregation: 'sum',
    comparator: 'lte',
    value: 3,
    dueOn: '2027-02-28',
  } as const

  it('a running limit under its cap is on track whatever its pace, until it goes over', () => {
    const under = judge(running, [entry('2027-01-04', 10), entry('2027-01-05', 80)])
    expect(under.result.status).toBe('behind')
    expect(under.use).toEqual({ share: 0.9, used: 90, under: true })
    expect(under.shown).toBe('on_track')
    const over = judge(running, [entry('2027-01-04', 120)])
    expect(over.use).toEqual({ share: 1, used: 120, under: false })
    // A span-long total has no period to start afresh in: over the cap, it stays missed.
    expect(over.shown).toBe('missed')
    expect(judge(running, [entry('2027-01-04', 120)], '2027-02-20').shown).toBe('missed')
    // Nothing logged yet uses none of the cap.
    expect(judge(running, []).use).toEqual({ share: 0, used: 0, under: true })
  })

  it('a weekly limit reads the share used in the week holding today', () => {
    // Jan 12 is a Tuesday: its week runs Jan 10 to 16. "2 of 3 = 67%".
    const two = judge(weekly, [entry('2027-01-05', 3), entry('2027-01-11', 1), entry(TODAY, 1)])
    expect(two.use?.share).toBeCloseTo(2 / 3, 10)
    expect(two).toMatchObject({ use: { used: 2, under: true }, shown: 'on_track' })
    // Over the cap, it is missed for the rest of the week.
    const over = judge(weekly, [entry('2027-01-11', 4)])
    expect(over).toMatchObject({ use: { share: 1, used: 4, under: false }, shown: 'missed' })
    // Last week's total is not this week's: nothing logged yet uses none.
    const fresh = { share: 0, used: 0, under: true }
    expect(judge(weekly, [entry('2027-01-05', 3)]).use).toEqual(fresh)
    // A highest has no value in an empty week, so this week shows no period at all.
    const highest = { ...weekly, aggregation: 'max' } as const
    expect(judge(highest, [entry('2027-01-05', 3)]).use).toEqual(fresh)
  })

  it('a monthly limit reads the month holding today', () => {
    const monthly = { ...weekly, window: 'month', aggregation: 'count', value: 4 } as const
    // A span from Jan 1, so January is a whole month and judged.
    const january = { startedOn: '2027-01-01', targetDate: null } as const
    const used = judge(monthly, [entry('2027-01-04', 1), entry('2027-01-11', 1)], TODAY, january)
    expect(used.shown).toBe('on_track')
    expect(used.use).toEqual({ share: 0.5, used: 2, under: true })
  })

  it("once its span is over, a windowed limit reads the period holding the span's last day", () => {
    const ended = { startedOn: '2027-01-03', targetDate: '2027-01-09' } as const
    const done = judge(weekly, [entry('2027-01-05', 2)], TODAY, ended)
    expect(done.use?.share).toBeCloseTo(2 / 3, 10)
    // Its last week (Jan 17 to 23) went empty: it used none, whatever an earlier week did.
    const later = { startedOn: '2027-01-03', targetDate: '2027-01-23' } as const
    expect(judge(weekly, [entry('2027-01-05', 3)], '2027-02-10', later).use).toEqual({
      share: 0,
      used: 0,
      under: true,
    })
    const reached = judge(reachedWeekly, [entry('2027-01-05', 3)], '2027-03-10')
    expect(reached.use).toEqual({ share: 0, used: 0, under: true })
  })

  it('once its span is over, the week its due date cuts short counts up to the due date', () => {
    // Due Wed Feb 3: the week of Jan 31 ends there for this limit, though it is never judged whole.
    const cut = { ...weekly, dueOn: '2027-02-03' }
    const over = judge(cut, [entry('2027-01-05', 1), entry('2027-02-01', 5)], '2027-02-10')
    expect(over.use).toEqual({ share: 1, used: 5, under: false })
    const under = judge(cut, [entry('2027-01-05', 1), entry('2027-02-01', 2)], '2027-02-10')
    expect(under.use).toEqual({ share: 2 / 3, used: 2, under: true })
    // Entries after the due date do not count.
    const late = judge(cut, [entry('2027-02-01', 2), entry('2027-02-05', 4)], '2027-02-10')
    expect(late.use?.used).toBe(2)
  })

  it('a limit that has not started has no cap use', () => {
    // Its span starts on a Tuesday: the leading part-week is shown, never judged.
    const midweek = { ...weekly, startsOn: TODAY }
    const early = judge(midweek, [entry(TODAY, 3)], '2027-01-13')
    expect(early.result.status).toBe('upcoming')
    expect(early).toMatchObject({ use: null, shown: 'upcoming' })
    expect(judge(running, [], TODAY, { startedOn: '2027-02-01', targetDate: null })).toMatchObject({
      use: null,
      shown: 'upcoming',
    })
  })

  it('a weekly total to bring under its cap is on track while this week is under', () => {
    // Last week's 5 lags the pace down to 3; this week's 1 is under the cap.
    const under = judge(reachedWeekly, [entry('2027-01-05', 5), entry('2027-01-11', 1)])
    expect(under.result.status).toBe('behind')
    expect(under.use?.share).toBeCloseTo(1 / 3, 10)
    expect(under.shown).toBe('on_track')
    // Over the cap this week too, it is missed for the rest of the week.
    const over = judge(reachedWeekly, [entry('2027-01-05', 5), entry('2027-01-11', 4)])
    expect(over).toMatchObject({ use: { share: 1, under: false }, shown: 'missed' })
  })

  describe('a windowed cap is judged by the period holding today while its span runs', () => {
    const undated = { ...reachedWeekly, dueOn: null }

    it.each([
      ['over the cap both weeks', [entry('2027-01-05', 5), entry('2027-01-11', 4)], 'missed'],
      ['first week only, 4 of 3', [entry('2027-01-11', 4)], 'missed'],
      ['first week only, 2 of 3', [entry('2027-01-11', 2)], 'on_track'],
      ['met last week, 4 this week', [entry('2027-01-05', 2), entry('2027-01-11', 4)], 'missed'],
      ['met last week, 1 this week', [entry('2027-01-05', 2), entry('2027-01-11', 1)], 'on_track'],
      ['a logged 0 this week', [entry('2027-01-11', 0)], 'on_track'],
      ['nothing logged at all', [], 'no_data'],
    ] as const)('%s', (_, entries, shown) => {
      expect(judge(undated, entries).shown).toBe(shown)
      expect(judge(reachedWeekly, entries).shown).toBe(shown)
    })

    it('starts afresh at on track in the next period', () => {
      const entries = [entry('2027-01-05', 4), entry('2027-01-11', 1)]
      expect(judge(undated, entries, '2027-01-06').shown).toBe('missed')
      expect(judge(undated, entries, TODAY).shown).toBe('on_track')
      expect(judge(weekly, entries, '2027-01-06').shown).toBe('missed')
      expect(judge(weekly, entries, TODAY).shown).toBe('on_track')
    })

    it('reads as judged once its span is over', () => {
      // Met in its first week; its last day (Feb 28, a period of its own) went over.
      const entries = [entry('2027-01-05', 2), entry('2027-02-28', 4)]
      const over = judge(reachedWeekly, entries, '2027-03-10')
      expect(over).toMatchObject({ shown: over.result.status, use: { under: false } })
      expect(over.shown).toBe('met')
    })
  })

  it('a cap of 0 is used up by anything over it', () => {
    const none = { ...weekly, value: 0 }
    expect(judge(none, [entry('2027-01-11', 0)]).use).toEqual({ share: 0, used: 0, under: true })
    expect(judge(none, [entry('2027-01-11', 2)]).use).toEqual({ share: 1, used: 2, under: false })
  })

  it('any other target has no cap and shows the status as judged, a floor included', () => {
    const floor = { ...running, aggregation: 'min', comparator: 'gte', value: 5 } as const
    const lagging = judge(
      { kind: 'reach', aggregation: 'max', comparator: 'gte', value: 100, dueOn: '2027-02-28' },
      [entry('2027-01-04', 1)],
    )
    expect(lagging).toMatchObject({ use: null, shown: 'behind' })
    expect(judge(floor, [entry('2027-01-04', 9)]).use).toBeNull()
  })

  it('rollUpTarget hands the goal the status the card shows, and the limit side', () => {
    const input = {
      target: { ...BASE_TARGET, ...running },
      dimension: 'count',
      goal: ONGOING,
      entries: [entry('2027-01-04', 90)],
      today: TODAY,
    } as const
    const result = computeTargetStatus(input)
    expect(rollUpTarget(input, result)).toEqual({
      kind: 'reach',
      limit: 'ceiling',
      result: { ...result, status: 'on_track' },
    })
  })
})

describe('an entry-window lenient target reads 100% until it fails, then 0%', () => {
  // As a 0 low end does: a limit not yet broken is not "nearly done" at 90 of
  // 100, and a broken one never lifts the goal's headline.
  const runningAtMost = {
    kind: 'reach' as const,
    aggregation: 'sum' as const,
    comparator: 'lte' as const,
    value: 100,
    dueOn: '2027-02-28',
  }

  it.each([
    ['a passing entry first', [10, 120]],
    ['the failing entry first', [120, 10]],
  ] as const)('missed reads 0, %s', (_, values) => {
    const entries = values.map((v, i) => entry(`2027-01-0${4 + i}`, v))
    const result = status(runningAtMost, entries, '2027-01-12')
    expect(result).toMatchObject({ status: 'missed', progress: 0, current: 130 })
  })

  it('missed after the due date reads 0', () => {
    const result = status(runningAtMost, [entry('2027-01-04', 150)], '2027-03-01')
    expect(result).toMatchObject({ status: 'missed', progress: 0 })
  })

  it.each([
    ['paced and behind', runningAtMost, 'behind'],
    ['undated', { ...runningAtMost, dueOn: null }, 'on_track'],
  ] as const)('under the limit reads 1: %s', (_, target, state) => {
    const entries = [entry('2027-01-04', 10), entry('2027-01-05', 80)]
    const result = status(target, entries, '2027-01-06')
    expect(result).toMatchObject({ status: state, progress: 1, current: 90 })
  })

  it('a falling running value judged "at least" reads the same', () => {
    const lowest = { ...runningAtMost, aggregation: 'min' as const, comparator: 'gte' as const }
    const target = { ...lowest, value: 5 }
    expect(status(target, [entry('2027-01-04', 9)], '2027-01-06').progress).toBe(1)
    const fell = status(target, [entry('2027-01-04', 9), entry('2027-01-05', 3)], '2027-01-06')
    expect(fell).toMatchObject({ status: 'missed', progress: 0 })
  })
})

describe('paceBound is the value the pace check compares against (#238)', () => {
  // Spans Jan 3 to Feb 28 (56 days); Jan 12 is 9 days in. Tolerance is 10% of |t - b|.
  const lowest = {
    kind: 'reach' as const,
    aggregation: 'min' as const,
    comparator: 'gte' as const,
    value: 50,
    dueOn: '2027-02-28',
  }
  const lows = [entry('2027-01-04', 60), entry('2027-01-05', 57.5)]

  it('is the pace line less the tolerance for "at least", so on track never reads past it', () => {
    const result = status(lowest, lows, '2027-01-12')
    expect(result.status).toBe('on_track')
    expect(result.expected).toBeCloseTo(60 - (10 * 9) / 56, 10)
    expect(result.paceBound).toBeCloseTo(60 - (10 * 9) / 56 - 1, 10)
    expect(result.current as number).toBeGreaterThanOrEqual(result.paceBound as number)
  })

  it('is the pace line plus the tolerance for "at most"', () => {
    const atMost = {
      ...lowest,
      aggregation: 'sum' as const,
      comparator: 'lte' as const,
      value: 100,
    }
    const spent = [entry('2027-01-04', 10), entry('2027-01-05', 80)]
    const result = status(atMost, spent, '2027-01-12')
    expect(result.status).toBe('behind')
    expect(result.paceBound).toBeCloseTo(10 + (90 * 9) / 56 + 9, 10)
  })

  it('keeps the bound for a strict target, whose baseline fails by design', () => {
    const climb = { ...lowest, aggregation: 'latest' as const, value: 100, baseline: 0 }
    const result = status(climb, [entry('2027-01-04', 20)], '2027-01-12')
    expect(result.status).toBe('on_track')
    expect(result.paceBound).toBeCloseTo((100 * 9) / 56 - 10, 10)
  })

  it('is null when the baseline of a running limit already fails it, and with no due date', () => {
    const below = status({ ...lowest, baseline: 45 }, [entry('2027-01-04', 52)], '2027-01-12')
    expect(below.expected).not.toBeNull()
    expect(below.paceBound).toBeNull()
    expect(status({ ...lowest, dueOn: null }, lows, '2027-01-12').paceBound).toBeNull()
  })
})

describe('a lenient target with only truncated periods is judged after its due date (#229)', () => {
  // Fri Feb 19 2027 starts the goal; the due date, Tue Feb 23, cuts the next
  // week short: the span holds no whole week, so its cut periods are all it has.
  const goal = { goal: { startedOn: '2027-02-19', targetDate: null } }
  const target = {
    kind: 'reach' as const,
    window: 'week' as const,
    aggregation: 'sum' as const,
    comparator: 'lte' as const,
    value: 600,
    dueOn: '2027-02-23',
  }

  it('reads met when a period stayed under the limit', () => {
    const entries = [entry('2027-02-19', 200), entry('2027-02-22', 100)]
    const result = status(target, entries, '2027-03-01', goal)
    expect(result).toMatchObject({ status: 'met', metOn: '2027-02-20' })
    expect(result.periods.map((p) => p.passed)).toEqual([true, true])
  })

  it('reads missed when the only logged period went over', () => {
    const result = status(target, [entry('2027-02-19', 700)], '2027-03-01', goal)
    expect(result).toMatchObject({ status: 'missed', metOn: null, current: 700 })
  })

  it('before the due date the cut periods still cannot meet', () => {
    const result = status(target, [entry('2027-02-19', 200)], '2027-02-22', goal)
    expect(result).toMatchObject({ status: 'no_data', metOn: null })
  })
})

describe('logged zeros, the unlogged flag and 0 low ends', () => {
  // Jan 3 2027 is a Sunday; Wed Jan 6 starts a goal mid-week.
  const midWeek = { goal: { startedOn: '2027-01-06', targetDate: null } }
  const counted = { dimension: 'count' as const }
  // A maintain target takes no due date of its own: a milestone goal's ends its span.
  const endsJan9 = { goal: { startedOn: '2027-01-03', targetDate: '2027-01-09' } }

  it('a logged 0 marks a period as logged but adds nothing to a count', () => {
    const atMostNone = {
      kind: 'below' as const,
      window: 'week' as const,
      aggregation: 'count' as const,
      value: 0,
    }
    const zero = [entry('2027-01-05', 0)]
    const result = status(atMostNone, zero, '2027-01-12', { ...counted, ...endsJan9 })
    expect(result).toMatchObject({ status: 'maintained', unlogged: null })
    expect(result.periods).toEqual([
      { start: '2027-01-03', end: '2027-01-09', value: 0, passed: true, partial: false },
    ])
    const reach = {
      ...atMostNone,
      kind: 'reach' as const,
      comparator: 'lte' as const,
      dueOn: '2027-01-09',
    }
    expect(status(reach, [entry('2027-01-05', 0)], '2027-01-12', counted)).toMatchObject({
      status: 'met',
      current: 0,
    })
  })

  it('a count tallies only entries above 0, by period and as a running count', () => {
    const entries = [entry('2027-01-04', 3), entry('2027-01-05', 0), entry('2027-01-06', 2)]
    const weekly = status(
      { kind: 'below', window: 'week', aggregation: 'count', value: 2 },
      entries,
      '2027-01-12',
      { ...counted, ...endsJan9 },
    )
    expect(weekly.periods[0]).toMatchObject({ value: 2, passed: true })
    const running = status({ aggregation: 'count', value: 3 }, entries, '2027-01-07', counted)
    expect(running.periods.map((p) => p.value)).toEqual([1, 1, 2])
  })

  it('a done measure still counts only its done entries', () => {
    const entries = [entry('2027-01-04', 1), entry('2027-01-05', 0)]
    const result = status(
      { kind: 'above', window: 'week', aggregation: 'count', value: 1 },
      entries,
      '2027-01-12',
      { dimension: 'done', ...endsJan9 },
    )
    expect(result.periods[0]).toMatchObject({ value: 1, passed: true })
  })

  it('a running at-most total with a due date is paced, so it can read behind', () => {
    const result = status(
      { kind: 'reach', aggregation: 'sum', comparator: 'lte', value: 100, dueOn: '2027-01-31' },
      [entry('2027-01-04', 10), entry('2027-01-05', 80)],
      '2027-01-06',
    )
    expect(result).toMatchObject({ status: 'behind', current: 90, metOn: null })
    expect(result.periods.map((p) => p.passed)).toEqual([null, null])
  })

  it('an empty closed leading period of an at-most maintain target is not charted', () => {
    const atMost = { kind: 'below' as const, window: 'week' as const, aggregation: 'sum' as const }
    const result = status({ ...atMost, value: 0 }, [], '2027-01-12', midWeek)
    expect(result.periods.map((p) => p.start)).toEqual(['2027-01-10'])
    expect(result.unlogged).toBeNull()
    // A strict target's empty leading week is a real 0, charted as before.
    const strict = status({ ...atMost, kind: 'above', value: 30 }, [], '2027-01-12', midWeek)
    expect(strict.periods.map((p) => [p.start, p.value, p.passed])).toEqual([
      ['2027-01-03', 0, null],
      ['2027-01-10', 0, null],
    ])
    // Still running, it is charted like the current period.
    const open = status({ ...atMost, value: 0 }, [], '2027-01-07', midWeek)
    expect(open.periods.map((p) => p.start)).toEqual(['2027-01-03'])
  })

  it('is not flagged unlogged when a logged 0 could not change anything', () => {
    const reach = {
      kind: 'reach' as const,
      window: 'week' as const,
      aggregation: 'sum' as const,
      comparator: 'lte' as const,
      value: 0,
    }
    // A truncated leading week of a lenient target is never judged on a pass.
    expect(status(reach, [], '2027-01-12', midWeek)).toMatchObject({ unlogged: null })
    // A met target stays met.
    const met = status(reach, [entry('2027-01-04', 0)], '2027-01-18')
    expect(met).toMatchObject({ status: 'met', unlogged: null })
    // After the due date a span of only truncated weeks is judged both ways.
    const cut = status({ ...reach, dueOn: '2027-01-12' }, [], '2027-01-14', midWeek)
    expect(cut).toMatchObject({
      status: 'no_data',
      unlogged: { start: '2027-01-10', end: '2027-01-12' },
    })
    // A week cut by the span start names only the days from the start on.
    const leadingOnly = status({ ...reach, dueOn: '2027-01-09' }, [], '2027-01-12', midWeek)
    expect(leadingOnly.unlogged).toEqual({ start: '2027-01-06', end: '2027-01-09' })
  })

  it.each([
    ['an above-0 sum, nothing logged', { kind: 'above' as const }, [], 1, 'maintained'],
    ['a 0-5 range, under the top', { kind: 'range' as const, valueHi: 5 }, [3], 1, 'on_track'],
    ['a 0-5 range, over the top', { kind: 'range' as const, valueHi: 5 }, [7], 0, 'breached'],
  ] as const)('a 0 low end gives a finite progress: %s', (_, shape, values, progress, state) => {
    const result = status(
      { ...shape, window: 'week', aggregation: 'sum', value: 0 },
      values.map((v) => entry('2027-01-04', v)),
      '2027-01-05',
    )
    expect(result).toMatchObject({ progress, status: state })
    const rolled = rollUpGoal({
      kind: 'ongoing',
      targetDate: null,
      today: '2027-01-05',
      doneEventCompleted: null,
      targets: [{ kind: shape.kind, limit: null, result }],
    })
    expect(rolled.progress).toBe(progress)
  })
})

describe('a lenient target logged only in its cut periods points at its empty whole ones', () => {
  // Fri Feb 19 2027 starts the goal and Tue Mar 9 is due: Feb 19-20 and Mar 7-9
  // are cut short, Feb 21-27 and Feb 28-Mar 6 are whole and went empty.
  const goal = { goal: { startedOn: '2027-02-19', targetDate: null } }
  const target = {
    kind: 'reach' as const,
    window: 'week' as const,
    aggregation: 'sum' as const,
    comparator: 'lte' as const,
    value: 600,
    dueOn: '2027-03-09',
  }
  const cutOnly = [entry('2027-02-19', 200), entry('2027-03-08', 100)]

  it('reads no data after its due date and is flagged unlogged, though its last period was logged', () => {
    const result = status(target, cutOnly, '2027-03-15', goal)
    expect(result).toMatchObject({
      status: 'no_data',
      metOn: null,
      // The latest empty whole week.
      unlogged: { start: '2027-02-28', end: '2027-03-06' },
    })
    expect(result.periods.map((p) => [p.start, p.passed])).toEqual([
      ['2027-02-14', null],
      ['2027-03-07', null],
    ])
  })

  it('a 0 logged in a whole week judges it, so the target reads met', () => {
    const result = status(target, [...cutOnly, entry('2027-02-23', 0)], '2027-03-15', goal)
    expect(result).toMatchObject({ status: 'met', metOn: '2027-02-27', unlogged: null })
  })

  it('an earlier empty whole week is flagged even when a later whole week went over', () => {
    const over = [entry('2027-02-19', 200), entry('2027-03-01', 700)]
    const result = status(target, over, '2027-03-15', goal)
    expect(result).toMatchObject({
      status: 'missed',
      unlogged: { start: '2027-02-21', end: '2027-02-27' },
    })
  })
})

describe('an entry-window lenient target with nothing logged by its due date', () => {
  const limit = {
    kind: 'reach' as const,
    aggregation: 'sum' as const,
    comparator: 'lte' as const,
    value: 100,
    dueOn: '2027-01-31',
  }

  it('reads no data, flagged unlogged: a logged 0 would meet it', () => {
    expect(status(limit, [], '2027-02-02')).toMatchObject({
      status: 'no_data',
      metOn: null,
      // From the span start to the due date.
      unlogged: { start: '2027-01-03', end: '2027-01-31' },
    })
    expect(status(limit, [entry('2027-01-10', 0)], '2027-02-02')).toMatchObject({
      status: 'met',
      metOn: '2027-01-31',
      unlogged: null,
    })
  })

  it('is not flagged before its due date, nor when a logged 0 would not pass', () => {
    expect(status(limit, [], '2027-01-20')).toMatchObject({ status: 'no_data', unlogged: null })
    const strict = { ...limit, comparator: 'gte' as const }
    expect(status(strict, [], '2027-02-02')).toMatchObject({ status: 'no_data', unlogged: null })
    const latest = { ...limit, aggregation: 'latest' as const }
    expect(status(latest, [], '2027-02-02')).toMatchObject({ status: 'no_data', unlogged: null })
  })
})

describe('a skipped period makes history count logged periods only', () => {
  // Jan 3 2027 is a Sunday. Max has no value for an empty week, so an empty
  // week is skipped whatever the target.
  const bestRun = { kind: 'above' as const, window: 'week' as const, aggregation: 'max' as const }

  it('an empty last week is skipped, though a 0 there would not count', () => {
    const result = status({ ...bestRun, value: 10 }, [entry('2027-01-04', 12)], '2027-01-18')
    expect(result).toMatchObject({ history: { passed: 1, judged: 1 }, skipped: true })
    expect(result.unlogged).toBeNull()
  })

  it('an empty week between judged ones is skipped', () => {
    const entries = [entry('2027-01-04', 12), entry('2027-01-18', 8)]
    const result = status({ ...bestRun, value: 10 }, entries, '2027-01-25')
    expect(result).toMatchObject({ history: { passed: 1, judged: 2 }, skipped: true })
  })

  it('empty weeks before the first judged one skip nothing', () => {
    const result = status({ ...bestRun, value: 10 }, [entry('2027-01-11', 12)], '2027-01-18')
    expect(result).toMatchObject({ history: { passed: 1, judged: 1 }, skipped: false })
  })

  it('an at-most sum: an empty last week is both skipped and unlogged', () => {
    const atMost = { kind: 'below' as const, window: 'week' as const, aggregation: 'sum' as const }
    const result = status({ ...atMost, value: 0 }, [entry('2027-01-04', 0)], '2027-01-18')
    expect(result).toMatchObject({
      skipped: true,
      unlogged: { start: '2027-01-10', end: '2027-01-16' },
    })
  })
})

describe('an empty current period with a 0 low end claims nothing', () => {
  // Jan 3 2027 is a Sunday. Max has no value for an empty week.
  const range = { kind: 'range' as const, window: 'week' as const, value: 0, valueHi: 5 }

  it('a 0-5 range on max with nothing logged reads no data at 0%, not on track at 100%', () => {
    const result = status({ ...range, aggregation: 'max' }, [], '2027-01-05')
    expect(result).toMatchObject({ status: 'no_data', progress: 0, current: null })
  })

  it('an empty current week falls back to the judged weeks', () => {
    const result = status({ ...range, aggregation: 'max' }, [entry('2027-01-04', 3)], '2027-01-12')
    // The history speaks, but last week's 3 is not this week's reading.
    expect(result).toMatchObject({ status: 'maintained', progress: 1, current: null })
  })

  it.each(['avg', 'latest'] as const)(
    'an empty current week on %s reads no current value, beside the judged history',
    (aggregation) => {
      const result = status(
        { ...range, aggregation, value: 2 },
        [entry('2027-01-04', 3)],
        '2027-01-12',
      )
      expect(result).toMatchObject({ status: 'maintained', current: null })
    },
  )

  it('a span already over keeps its last judged value as the reading', () => {
    const over = { goal: { startedOn: '2027-01-03', targetDate: '2027-01-16' } }
    const result = status(
      { ...range, aggregation: 'avg', value: 2 },
      [entry('2027-01-04', 3)],
      '2027-01-20',
      over,
    )
    expect(result).toMatchObject({ current: 3 })
  })

  it('a positive low end on max still paces an empty current week', () => {
    const result = status(
      { kind: 'above', window: 'week', aggregation: 'max', value: 10 },
      [],
      '2027-01-08',
    )
    expect(result).toMatchObject({ status: 'behind', progress: 0 })
  })
})

describe('rollUpGoal', () => {
  const r = (statusValue: TargetStatusResult['status'], progress: number): TargetStatusResult => ({
    status: statusValue,
    progress,
    current: null,
    expected: null,
    paceBound: null,
    metOn: null,
    periods: [],
    history: null,
    unlogged: null,
    skipped: false,
  })
  const base = {
    kind: 'ongoing' as const,
    targetDate: null,
    today: '2027-03-01',
    doneEventCompleted: null,
  }

  it('example D: a milestone on track at 70%', () => {
    const result = rollUpGoal({
      ...base,
      kind: 'milestone',
      targetDate: '2027-04-11',
      doneEventCompleted: false,
      targets: [
        { kind: 'above', limit: null, result: r('on_track', 0.4) },
        { kind: 'reach', limit: null, result: r('on_track', 0.69) },
        { kind: 'checkpoint', limit: null, result: r('met', 1) },
      ],
    })
    expect(result.status).toBe('on_track')
    expect(result.progress).toBeCloseTo(0.6967, 3)
  })

  it('a milestone is met by its completed done event', () => {
    expect(
      rollUpGoal({
        ...base,
        kind: 'milestone',
        targetDate: '2027-04-11',
        doneEventCompleted: true,
        targets: [{ kind: 'above', limit: null, result: r('behind', 0.2) }],
      }),
    ).toEqual({ status: 'met', progress: 1 })
  })

  it('with no done event, a milestone is met when every achievement target is', () => {
    const goal = { ...base, kind: 'milestone' as const, targetDate: '2027-04-11' }
    expect(
      rollUpGoal({
        ...goal,
        targets: [
          { kind: 'reach', limit: null, result: r('met', 1) },
          { kind: 'above', limit: null, result: r('breached', 0) },
        ],
      }).status,
    ).toBe('met')
    expect(
      rollUpGoal({ ...goal, targets: [{ kind: 'above', limit: null, result: r('maintained', 1) }] })
        .status,
    ).toBe('maintained')
  })

  it('a milestone past its date and not met is missed', () => {
    expect(
      rollUpGoal({
        ...base,
        kind: 'milestone',
        targetDate: '2027-02-01',
        doneEventCompleted: false,
        targets: [{ kind: 'reach', limit: null, result: r('on_track', 0.5) }],
      }),
    ).toEqual({ status: 'missed', progress: 0.5 })
  })

  it('an ongoing goal takes the worst target status, and is never met as a whole', () => {
    expect(
      rollUpGoal({
        ...base,
        targets: [
          { kind: 'above', limit: null, result: r('maintained', 1) },
          { kind: 'reach', limit: null, result: r('behind', 0.2) },
          { kind: 'below', limit: null, result: r('breached', 0) },
        ],
      }).status,
    ).toBe('breached')
    expect(
      rollUpGoal({
        ...base,
        targets: [
          { kind: 'reach', limit: null, result: r('met', 1) },
          { kind: 'change', limit: null, result: r('met', 1) },
        ],
      }),
    ).toEqual({ status: 'maintained', progress: 1 })
    expect(
      rollUpGoal({
        ...base,
        targets: [
          { kind: 'reach', limit: null, result: r('no_data', 0) },
          { kind: 'above', limit: null, result: r('upcoming', 0) },
          { kind: 'above', limit: null, result: r('on_track', 0.5) },
        ],
      }).status,
    ).toBe('no_data')
  })

  it('a goal with no targets has no data and no percent', () => {
    expect(rollUpGoal({ ...base, targets: [] })).toEqual({ status: 'no_data', progress: null })
  })

  it('a ceiling counts by the status rollUpTarget judged; a floor holding counts as on track', () => {
    // `limitStatus` already judged a ceiling by its cap: the goal takes its status as is.
    expect(
      rollUpGoal({
        ...base,
        targets: [
          { kind: 'below', limit: 'ceiling', result: r('missed', 1) },
          { kind: 'above', limit: null, result: r('maintained', 1) },
        ],
      }).status,
    ).toBe('missed')
    expect(
      rollUpGoal({
        ...base,
        targets: [{ kind: 'reach', limit: 'floor', result: r('behind', 1) }],
      }).status,
    ).toBe('on_track')
    // A non-limit target behind its pace still reads Behind.
    expect(
      rollUpGoal({
        ...base,
        targets: [
          { kind: 'reach', limit: 'ceiling', result: r('on_track', 1) },
          { kind: 'reach', limit: null, result: r('behind', 0.2) },
        ],
      }).status,
    ).toBe('behind')
  })

  it('a limit gone over its cap still counts against the goal', () => {
    expect(
      rollUpGoal({
        ...base,
        targets: [
          { kind: 'reach', limit: 'ceiling', result: r('missed', 0) },
          { kind: 'above', limit: null, result: r('maintained', 1) },
        ],
      }),
    ).toEqual({ status: 'missed', progress: 1 })
  })

  it('progress is the mean of the non-limit targets, and null when every target is a limit', () => {
    expect(
      rollUpGoal({
        ...base,
        targets: [
          { kind: 'reach', limit: 'ceiling', result: r('on_track', 1) },
          { kind: 'reach', limit: null, result: r('on_track', 0.4) },
          { kind: 'above', limit: null, result: r('on_track', 0.6) },
        ],
      }).progress,
    ).toBeCloseTo(0.5, 10)
    expect(
      rollUpGoal({
        ...base,
        targets: [
          { kind: 'reach', limit: 'ceiling', result: r('on_track', 1) },
          { kind: 'reach', limit: 'floor', result: r('behind', 1) },
        ],
      }),
    ).toEqual({ status: 'on_track', progress: null })
    const milestone = {
      ...base,
      kind: 'milestone' as const,
      targetDate: '2027-04-11',
      doneEventCompleted: true,
    }
    expect(
      rollUpGoal({
        ...milestone,
        targets: [{ kind: 'reach', limit: 'ceiling', result: r('on_track', 1) }],
      }),
    ).toEqual({ status: 'met', progress: null })
    expect(
      rollUpGoal({
        ...milestone,
        doneEventCompleted: null,
        today: '2027-04-12',
        targets: [{ kind: 'reach', limit: 'ceiling', result: r('met', 1) }],
      }),
    ).toEqual({ status: 'met', progress: null })
    expect(
      rollUpGoal({
        ...milestone,
        doneEventCompleted: null,
        today: '2027-04-12',
        targets: [{ kind: 'reach', limit: 'ceiling', result: r('on_track', 1) }],
      }),
    ).toEqual({ status: 'missed', progress: null })
  })
})

// Design §2.6 D, end to end: one run log feeds all three targets of a
// milestone started Sun Jan 3 with the race on Apr 11; today is Mon Mar 1.
describe('example D: marathon milestone (above week sum, reach entry max, checkpoint)', () => {
  const MARATHON = { startedOn: '2027-01-03', targetDate: '2027-04-11' } as const
  const TODAY = '2027-03-01'
  const RUNS: readonly StatusEntry[] = [
    // Weeks from Jan 3: 14, 16, 18 (misses), then 30.5, 31, 32 (passes).
    entry('2027-01-03', 6),
    entry('2027-01-05', 8),
    entry('2027-01-10', 8),
    entry('2027-01-13', 8),
    entry('2027-01-17', 9),
    entry('2027-01-20', 9),
    entry('2027-01-24', 10.5),
    entry('2027-01-26', 10),
    entry('2027-01-28', 10),
    entry('2027-01-31', 12),
    entry('2027-02-02', 10),
    entry('2027-02-04', 9),
    entry('2027-02-07', 14),
    entry('2027-02-09', 10),
    entry('2027-02-11', 8),
    // Feb 14-20: 18, a miss. Feb 21-27: 32, with the longest run so far.
    entry('2027-02-14', 10),
    entry('2027-02-17', 8),
    entry('2027-02-21', 24),
    entry('2027-02-24', 8),
    // The current week (from Sun Feb 28).
    entry('2027-02-28', 12),
  ]
  type Spec = Partial<StatusTarget> & Pick<StatusTarget, 'kind'>
  const WEEKLY: Spec = {
    kind: 'above',
    window: 'week',
    aggregation: 'sum',
    comparator: null,
    value: 30,
  }
  const LONGEST: Spec = { kind: 'reach', aggregation: 'max', value: 32, dueOn: '2027-03-21' }
  const CHECKPOINT: Spec = {
    kind: 'checkpoint',
    aggregation: 'max',
    value: 10,
    dueOn: '2027-01-31',
  }
  const LONGEST_PROGRESS = (24 - 6) / (32 - 6)
  const TARGETS = [
    ['weekly km >= 30', WEEKLY, 'on_track', 12 / 30],
    ['longest run >= 32 km by Mar 21', LONGEST, 'on_track', LONGEST_PROGRESS],
    ['checkpoint: a 10 km run by Jan 31', CHECKPOINT, 'met', 1],
  ] as const
  const compute = (target: Partial<StatusTarget>): TargetStatusResult =>
    status(target, RUNS, TODAY, { goal: MARATHON })

  it.each(TARGETS)('%s', (_name, target, expected, progress) => {
    const result = compute(target)
    expect(result.status).toBe(expected)
    expect(result.progress).toBeCloseTo(progress, 10)
  })

  it('weekly: f = 1/7 on Monday, and 3 of the last 4 complete weeks passed', () => {
    const result = compute(WEEKLY)
    expect(result.current).toBe(12)
    expect(result.expected).toBeCloseTo(30 / 7, 10)
    const complete = result.periods.filter((p) => !p.partial)
    expect(complete.slice(-4).map((p) => p.passed)).toEqual([true, true, false, true])
    expect(result.history).toEqual({ passed: 4, judged: 8 })
  })

  it('longest run: paced from the first run (6) to 32 over 77 days, 57 in', () => {
    const result = compute(LONGEST)
    expect(result.current).toBe(24)
    expect(result.expected).toBeCloseTo(6 + (26 * 57) / 77, 10)
    // On track down to E - tol = 25.25 - 2.6 = 22.65.
    expect(24).toBeGreaterThanOrEqual((result.expected as number) - PACE_TOLERANCE * 26)
  })

  it('checkpoint: met by the 10.5 km run on Jan 24', () => {
    expect(compute(CHECKPOINT).metOn).toBe('2027-01-24')
  })

  it('goal: on track at 70% while the race is pending, met once it is completed', () => {
    const targets = TARGETS.map(([, target]) => ({
      kind: target.kind,
      limit: runningLimitOf({ ...BASE_TARGET, ...target }),
      result: compute(target),
    }))
    const goal = { kind: 'milestone', targetDate: MARATHON.targetDate, today: TODAY } as const
    const pending = rollUpGoal({ ...goal, doneEventCompleted: false, targets })
    expect(pending.status).toBe('on_track')
    expect(pending.progress).toBeCloseTo((0.4 + LONGEST_PROGRESS + 1) / 3, 10)
    expect(Math.round((pending.progress as number) * 100)).toBe(70)
    expect(rollUpGoal({ ...goal, doneEventCompleted: true, targets })).toEqual({
      status: 'met',
      progress: 1,
    })
  })
})

// A target added in an edit is stamped with the day it was added (`saveGoalChanges`),
// so it is judged from then, not from the day the goal itself started.
describe('a target added to an older goal counts from its own start', () => {
  const OLD_GOAL = { startedOn: '2026-06-01', targetDate: null } as const
  const ADDED_ON = '2026-12-09' // a Wednesday
  const added = (
    target: Partial<StatusTarget>,
    entries: readonly StatusEntry[],
    today: string,
  ): TargetStatusResult => status(target, entries, today, { goal: OLD_GOAL })

  const weekly = {
    kind: 'above',
    window: 'week',
    aggregation: 'sum',
    comparator: null,
    value: 30,
  } as const

  it('a weekly "at least 30" has no failed weeks behind it on the day it is added', () => {
    const result = added({ ...weekly, startsOn: ADDED_ON }, [], ADDED_ON)
    // Its first week is partial: shown, never judged.
    expect(result.status).toBe('upcoming')
    expect(result.history).toEqual({ passed: 0, judged: 0 })
    expect(result.periods.filter((p) => p.passed === false)).toEqual([])
    // Judged from the goal's start instead, every week since June would have failed.
    const fromGoalStart = added({ ...weekly, startsOn: null }, [], ADDED_ON)
    expect(fromGoalStart.history?.passed).toBe(0)
    expect(fromGoalStart.history?.judged).toBeGreaterThan(0)
  })

  it('its first whole week is the first one judged', () => {
    const result = added({ ...weekly, startsOn: ADDED_ON }, [entry('2026-12-15', 31)], '2026-12-21')
    expect(result.history).toEqual({ passed: 1, judged: 1 })
  })

  it('a "lose 5 by 2027-01-09" is on track on day one, its pace line starting that day', () => {
    const lose = {
      kind: 'change',
      comparator: null,
      value: -5,
      baseline: 90,
      dueOn: '2027-01-09',
    } as const
    const result = added({ ...lose, startsOn: ADDED_ON }, [entry(ADDED_ON, 90)], ADDED_ON)
    expect(result.status).toBe('on_track')
    expect(result.expected).toBe(90)
    // Paced from June, the same reading is already six months late.
    expect(added({ ...lose, startsOn: null }, [entry(ADDED_ON, 90)], ADDED_ON).status).toBe(
      'behind',
    )
  })
})
