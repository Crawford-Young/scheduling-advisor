import { describe, expect, it } from 'vitest'
import type { OwnerEntry, OwnerGoal, OwnerMeasure, OwnerTarget } from '@/server/queries/goals'
import { DEFAULT_UNIT_PREFS, KM_PER_MILE, type UnitPrefs } from '@/lib/units'
import {
  type ChartModel,
  type TargetView,
  STATUS_LABEL,
  STATUS_TONE_CLASS,
  MAX_LISTED_ENTRIES,
  buildGoalView,
  buildMeasureViews,
  formatLocalDate,
  goalHeadline,
  plainAmount,
} from './view'

const MILES: UnitPrefs = { massUnit: 'kg', distanceUnit: 'mi' }

let seq = 0
function entry(localDate: string, value: number): OwnerEntry {
  seq += 1
  const at = new Date(`${localDate}T12:00:00Z`)
  return {
    id: `e${seq}`,
    value,
    localDate,
    occurredAt: at,
    createdAt: at,
    source: 'manual',
    note: null,
  }
}

function target(overrides: Partial<OwnerTarget>): OwnerTarget {
  return {
    id: 't1',
    goalId: 'g1',
    measureId: 'm1',
    position: 0,
    label: 'Target',
    kind: 'above',
    window: 'entry',
    aggregation: 'latest',
    comparator: null,
    value: 1,
    valueHi: null,
    baseline: null,
    startsOn: null,
    dueOn: null,
    ...overrides,
  }
}

function goal(targets: OwnerTarget[], archivedAt: Date | null = null): OwnerGoal {
  return {
    id: 'g1',
    title: 'Run more',
    startedOn: '2027-01-03',
    targetDate: null,
    archivedAt,
    kind: 'ongoing',
    shareLevel: 'private',
    doneEvent: null,
    targets,
    links: [],
  }
}

function measure(overrides: Partial<OwnerMeasure>): OwnerMeasure {
  return {
    id: 'm1',
    name: 'Distance',
    dimension: 'distance',
    freeUnit: null,
    entries: [],
    ...overrides,
  }
}

describe('formatLocalDate', () => {
  it('reads a local date as a short day without shifting zones', () => {
    expect(formatLocalDate('2027-02-14')).toBe('Feb 14, 2027')
  })
})

describe('plainAmount', () => {
  it('drops the unit word for unit dimensions and keeps duration and done whole', () => {
    expect(plainAmount('distance', 18, MILES, null)).toBe('11.18')
    expect(plainAmount('free', 3, DEFAULT_UNIT_PREFS, 'pages')).toBe('3')
    expect(plainAmount('count', 4, DEFAULT_UNIT_PREFS, null)).toBe('4')
    expect(plainAmount('duration', 90, DEFAULT_UNIT_PREFS, null)).toBe('1 h 30 min')
  })
})

describe('status presentation', () => {
  it('labels every status and gives each a tone class', () => {
    expect(STATUS_LABEL.on_track).toBe('On track')
    expect(STATUS_LABEL.no_data).toBe('No data yet')
    expect(STATUS_TONE_CLASS.breached).toBe('text-destructive-text')
    expect(STATUS_TONE_CLASS.maintained).toBe('text-success-text')
    expect(STATUS_TONE_CLASS.behind).toBe('text-warning-text')
    expect(STATUS_TONE_CLASS.upcoming).toBe('text-muted-foreground')
  })
})

describe('goalHeadline', () => {
  it('reads a met milestone as Achieved and rounds progress to a whole percent', () => {
    expect(goalHeadline('milestone', { status: 'met', progress: 1 })).toEqual({
      statusLabel: 'Achieved',
      progressPercent: 100,
    })
  })

  it('keeps the status word otherwise', () => {
    expect(goalHeadline('ongoing', { status: 'met', progress: 0.456 })).toEqual({
      statusLabel: 'Met',
      progressPercent: 46,
    })
    expect(goalHeadline('milestone', { status: 'missed', progress: 0.2 })).toEqual({
      statusLabel: 'Missed',
      progressPercent: 20,
    })
  })

  it('shows no percent when the roll-up has none (every target a limit, #238)', () => {
    expect(goalHeadline('ongoing', { status: 'on_track', progress: null })).toEqual({
      statusLabel: 'On track',
      progressPercent: null,
    })
  })
})

describe('buildGoalView', () => {
  it('example B: a weekly distance total in miles reads "11.18 of 20 mi this week"', () => {
    const weekly = target({
      label: 'Weekly running',
      window: 'week',
      aggregation: 'sum',
      value: 20 * KM_PER_MILE,
      startsOn: '2027-02-07',
    })
    const m = measure({
      entries: [
        entry('2027-02-07', 17),
        entry('2027-02-09', 16),
        entry('2027-02-14', 8),
        entry('2027-02-16', 10),
      ],
    })
    const view = buildGoalView(goal([weekly]), [m], '2027-02-18', MILES)
    const [t] = view.targets
    expect(t?.status).toBe('on_track')
    expect(t?.reading).toBe('11.18 of 20 mi this week')
    expect(t?.rule).toBe('Weekly total: at least 20 mi')
    expect(t?.history).toBe('Met last week')
    expect(t?.progressPercent).toBe(56)
    expect(view.status).toBe('on_track')
    expect(view.progressPercent).toBe(56)
    expect(view.archived).toBe(false)
    expect(t?.chart.shape).toBe('bars')
    expect(t?.chart.unit).toBe('mi')
    expect(t?.chart.line).toEqual({ lo: 20, hi: null })
    expect(t?.chart.points.map((p) => p.label)).toEqual(['Feb 7, 2027', 'Feb 14, 2027'])
    expect(t?.chart.points.at(-1)).toMatchObject({ inProgress: true, passed: null })
  })

  it('a leading partial week that is over is not in progress; the current week is', () => {
    const weekly = target({ window: 'week', aggregation: 'sum', value: 30, startsOn: '2027-02-10' })
    const m = measure({ entries: [entry('2027-02-11', 12), entry('2027-02-15', 5)] })
    const view = buildGoalView(goal([weekly]), [m], '2027-02-16', DEFAULT_UNIT_PREFS)
    expect(view.targets[0]?.chart.points).toEqual([
      { start: '2027-02-07', label: 'Feb 7, 2027', value: 12, passed: null, inProgress: false },
      { start: '2027-02-14', label: 'Feb 14, 2027', value: 5, passed: null, inProgress: true },
    ])
  })

  it('example A: a change target names its start and its pace', () => {
    const lose = target({
      label: 'Lose 5 kg',
      kind: 'change',
      value: -5,
      baseline: 82,
      startsOn: '2027-01-04',
      dueOn: '2027-04-04',
    })
    const m = measure({ name: 'Weight', dimension: 'mass', entries: [entry('2027-02-14', 79.4)] })
    const view = buildGoalView(goal([lose]), [m], '2027-02-15', DEFAULT_UNIT_PREFS)
    const [t] = view.targets
    expect(t?.status).toBe('on_track')
    expect(t?.rule).toBe('Latest: down 5.0 kg from 82.0 kg by Apr 4, 2027')
    expect(t?.reading).toBe('Now 79.4 kg, aiming for 77.0 kg')
    expect(t?.progressPercent).toBe(52)
    expect(t?.chart.shape).toBe('points')
    expect(t?.chart.line).toEqual({ lo: 77, hi: null })
  })

  it("an entry chart of an achievement target carries the target's status for its dots", () => {
    const lose = target({ kind: 'change', value: -5, baseline: 82, dueOn: '2027-04-04' })
    const each = target({ id: 't2', kind: 'above', aggregation: 'latest', value: 70 })
    const weekly = target({ id: 't3', kind: 'reach', comparator: 'gte', window: 'week', value: 9 })
    const m = measure({ name: 'Weight', dimension: 'mass', entries: [entry('2027-02-14', 79.4)] })
    const view = buildGoalView(goal([lose, each, weekly]), [m], '2027-02-15', DEFAULT_UNIT_PREFS)
    // 79.4 kg has not reached 77 kg, so the entry itself reads not passed ...
    expect(view.targets[0]?.chart.points.map((p) => p.passed)).toEqual([false])
    // ... while the target is on track: the dots follow that, not the entry.
    expect(view.targets[0]?.status).toBe('on_track')
    expect(view.targets[0]?.chart.pointStatus).toBe('on_track')
    // A maintain target's entries are each a pass or a breach of their own,
    // and period bars are judged per period.
    expect(view.targets[1]?.chart.pointStatus).toBeUndefined()
    expect(view.targets[2]?.chart.pointStatus).toBeUndefined()
  })

  it('a met reach target says when, and an up change reads "up"', () => {
    const reach = target({ kind: 'reach', comparator: 'gte', aggregation: 'max', value: 10 })
    const gain = target({ id: 't2', kind: 'change', value: 2, baseline: 1 })
    const m = measure({ entries: [entry('2027-01-24', 10.5)] })
    const view = buildGoalView(goal([reach, gain]), [m], '2027-02-01', DEFAULT_UNIT_PREFS)
    expect(view.targets[0]?.reading).toBe('Met on Jan 24, 2027 (now 10.5 km)')
    expect(view.targets[0]?.rule).toBe('Best: at least 10 km')
    expect(view.targets[1]?.rule).toBe('Latest: up 2 km from 1 km')
  })

  it('a reach at most, a lowest, a running total and a count read their scope', () => {
    const atMost = target({ kind: 'reach', comparator: 'lte', aggregation: 'min', value: 5 })
    const total = target({
      id: 't2',
      kind: 'reach',
      comparator: 'gte',
      aggregation: 'sum',
      value: 9,
    })
    const avg = target({ id: 't3', kind: 'reach', comparator: 'gte', aggregation: 'avg', value: 9 })
    const count = target({
      id: 't4',
      kind: 'reach',
      comparator: 'gte',
      aggregation: 'count',
      value: 9,
    })
    const view = buildGoalView(
      goal([atMost, total, avg, count]),
      [measure({})],
      '2027-02-01',
      DEFAULT_UNIT_PREFS,
    )
    expect(view.targets.map((t) => t.rule)).toEqual([
      'Lowest: at most 5 km',
      'Running total: at least 9 km',
      'Average: at least 9 km',
      'Count: at least 9',
    ])
    expect(view.targets[0]?.reading).toBe('No entries yet')
    expect(view.status).toBe('no_data')
  })

  it('example C: a weekly average range breached last week shows the current week so far', () => {
    const band = target({
      kind: 'range',
      window: 'week',
      aggregation: 'avg',
      value: 70,
      valueHi: 74,
    })
    const m = measure({
      name: 'Weight',
      dimension: 'mass',
      entries: [
        entry('2027-02-07', 73.8),
        entry('2027-02-09', 74.6),
        entry('2027-02-11', 74.1),
        entry('2027-02-15', 73.9),
      ],
    })
    const view = buildGoalView(goal([band]), [m], '2027-02-18', DEFAULT_UNIT_PREFS)
    const [t] = view.targets
    expect(t?.status).toBe('breached')
    expect(t?.rule).toBe('Weekly average: between 70.0 kg and 74.0 kg')
    expect(t?.reading).toBe('So far 73.9 kg this week')
    expect(t?.history).toBe('Missed last week')
    expect(t?.chart.line).toEqual({ lo: 70, hi: 74 })
  })

  it('a daily and a monthly maintain read their period and history counts', () => {
    const daily = target({ kind: 'below', window: 'day', aggregation: 'count', value: 3 })
    const monthly = target({
      id: 't2',
      kind: 'above',
      window: 'month',
      aggregation: 'max',
      value: 1,
    })
    const m = measure({
      name: 'Coffee',
      dimension: 'count',
      entries: [entry('2027-01-04', 1), entry('2027-01-05', 1), entry('2027-03-01', 1)],
    })
    const view = buildGoalView(goal([daily, monthly]), [m], '2027-03-01', DEFAULT_UNIT_PREFS)
    expect(view.targets[0]?.rule).toBe('Daily count: at most 3')
    expect(view.targets[0]?.reading).toBe('1 of 3 today')
    // Yesterday went unlogged, so the history speaks of logged days only.
    expect(view.targets[0]?.history).toMatch(/^Met \d+ of the last \d+ logged days$/)
    expect(view.targets[1]?.rule).toBe('Monthly highest: at least 1')
    expect(view.targets[1]?.reading).toBe('So far 1 this month')
    expect(view.targets[1]?.history).toBeNull()
  })

  it('a maintain on each entry reads the latest value and has no history', () => {
    const sleep = target({ kind: 'above', value: 420 })
    const m = measure({ name: 'Sleep', dimension: 'duration', entries: [entry('2027-02-01', 400)] })
    const view = buildGoalView(goal([sleep]), [m], '2027-02-02', DEFAULT_UNIT_PREFS)
    expect(view.targets[0]?.rule).toBe('Each entry: at least 7 h')
    expect(view.targets[0]?.reading).toBe('Latest 6 h 40 min')
    expect(view.targets[0]?.history).toBeNull()
    expect(view.targets[0]?.chart.unit).toBe('min')
  })

  it('a done measure and a free unit render; a missing measure has no entries', () => {
    const done = target({ kind: 'above', window: 'week', aggregation: 'count', value: 3 })
    const pages = target({
      id: 't2',
      measureId: 'm2',
      kind: 'above',
      window: 'week',
      aggregation: 'sum',
      value: 50,
    })
    const orphan = target({ id: 't3', measureId: 'missing' })
    const view = buildGoalView(
      goal([done, pages, orphan], new Date()),
      [
        measure({ name: 'Stretch', dimension: 'done' }),
        measure({ id: 'm2', name: 'Reading', dimension: 'free', freeUnit: 'pages' }),
      ],
      '2027-02-02',
      DEFAULT_UNIT_PREFS,
    )
    expect(view.archived).toBe(true)
    expect(view.targets[0]?.rule).toBe('Weekly count: at least 3')
    expect(view.targets[1]?.rule).toBe('Weekly total: at least 50 pages')
    expect(view.targets[1]?.chart.unit).toBe('pages')
    expect(view.targets[2]?.measureName).toBe('Unknown measure')
    expect(view.targets[2]?.reading).toBe('No entries yet')
    expect(view.habits).toEqual([])
  })

  it('names the linked habits in their order', () => {
    const linked: OwnerGoal = {
      ...goal([]),
      links: [
        { seriesId: 's1', title: 'Long run', promptMeasureId: 'm1', promptMeasureName: 'Distance' },
        { seriesId: 's2', title: 'Run', promptMeasureId: null, promptMeasureName: null },
      ],
    }
    expect(buildGoalView(linked, [], '2027-02-02', DEFAULT_UNIT_PREFS).habits).toEqual([
      'Long run',
      'Run',
    ])
  })

  it('an at-most target with an empty last period hints how to count it (#229)', () => {
    const atMost = { kind: 'below' as const, aggregation: 'sum' as const, value: 0 }
    const weekly = target({ ...atMost, window: 'week' })
    const daily = target({ ...atMost, id: 't2', window: 'day' })
    const monthly = target({ ...atMost, id: 't3', window: 'month' })
    const m = measure({ name: 'Drinks', dimension: 'count' })
    const view = buildGoalView(
      goal([weekly, daily, monthly]),
      [m],
      '2027-03-02',
      DEFAULT_UNIT_PREFS,
    )
    // Tue Mar 2 2027: the empty periods are Feb 21-27, Mar 1 and February.
    expect(view.targets.map((t) => t.hint)).toEqual([
      'Log 0 dated between Feb 21, 2027 and Feb 27, 2027 to count that week',
      'Log 0 dated Mar 1, 2027 to count that day',
      'Log 0 dated between Feb 1, 2027 and Feb 28, 2027 to count that month',
    ])
    expect(view.targets[0]?.history).toBeNull()

    const logged = measure({ ...m, entries: [entry('2027-02-22', 0), entry('2027-03-01', 0)] })
    const counted = buildGoalView(goal([weekly, daily]), [logged], '2027-03-02', DEFAULT_UNIT_PREFS)
    expect(counted.targets.map((t) => t.hint)).toEqual([null, null])
    expect(counted.targets[0]?.history).toBe('Met last week')
  })

  describe('unlogged periods: history, hints and a 0 low end', () => {
    const atMost = { kind: 'below' as const, aggregation: 'sum' as const, value: 0 }
    const periodic = [
      target({ ...atMost, window: 'day' }),
      target({ ...atMost, id: 't2', window: 'week' }),
      target({ ...atMost, id: 't3', window: 'month' }),
    ]
    const drinks = (entries: OwnerEntry[]): OwnerMeasure =>
      measure({ name: 'Drinks', dimension: 'count', entries })

    it('history makes no claim about an unlogged last period', () => {
      // From Jan 1, every month is whole. Apr 2 2027: yesterday, last week and
      // March were all left empty.
      const fromJan1 = { ...goal(periodic), startedOn: '2027-01-01' }
      const histories = (entries: OwnerEntry[]): (string | null)[] =>
        buildGoalView(fromJan1, [drinks(entries)], '2027-04-02', DEFAULT_UNIT_PREFS).targets.map(
          (t) => t.history,
        )
      expect(histories([entry('2027-02-16', 0)])).toEqual([
        'Met the last logged day',
        'Met the last logged week',
        'Met the last logged month',
      ])
      expect(histories([entry('2027-02-16', 1)])[1]).toBe('Missed the last logged week')
      expect(histories([entry('2027-01-15', 0), entry('2027-02-16', 0)])).toEqual([
        'Met 2 of the last 2 logged days',
        'Met 2 of the last 2 logged weeks',
        'Met 2 of the last 2 logged months',
      ])
    })

    it('a done measure is counted by marking Not done', () => {
      const habit = measure({ name: 'Smoked', dimension: 'done' })
      const done = { kind: 'below' as const, aggregation: 'count' as const, value: 0 }
      const view = buildGoalView(
        goal([target({ ...done, window: 'week' }), target({ ...done, id: 't2', window: 'day' })]),
        [habit],
        '2027-03-02',
        DEFAULT_UNIT_PREFS,
      )
      expect(view.targets.map((t) => t.hint)).toEqual([
        'Mark Not done dated between Feb 21, 2027 and Feb 27, 2027 to count that week',
        'Mark Not done dated Mar 1, 2027 to count that day',
      ])
    })

    it('a target met in an earlier week shows no hint, and reads on track while this week is under', () => {
      const reach = target({
        kind: 'reach',
        window: 'week',
        aggregation: 'sum',
        comparator: 'lte',
        value: 0,
      })
      const view = buildGoalView(
        goal([reach]),
        [drinks([entry('2027-01-04', 0)])],
        '2027-01-18',
        DEFAULT_UNIT_PREFS,
      )
      // Met in its first week; while its span runs it reads this week's use (#238).
      expect(view.targets[0]).toMatchObject({ status: 'on_track', hint: null })
    })

    it('history names logged weeks after a skipped week on max, min, avg and latest', () => {
      // Jan 3 2027 is a Sunday. None of these has a value for an empty week.
      const each = (['max', 'min', 'avg', 'latest'] as const).map((aggregation, i) =>
        target({ id: `t${i}`, kind: 'above', window: 'week', aggregation, value: 10 }),
      )
      const histories = (entries: OwnerEntry[], today: string): (string | null)[] =>
        buildGoalView(goal(each), [measure({ entries })], today, DEFAULT_UNIT_PREFS).targets.map(
          (t) => t.history,
        )
      const lastWeekEmpty = histories([entry('2027-01-04', 12)], '2027-01-18')
      expect(lastWeekEmpty).toEqual(Array(4).fill('Met the last logged week'))
      const gap = histories([entry('2027-01-04', 12), entry('2027-01-18', 12)], '2027-01-25')
      expect(gap).toEqual(Array(4).fill('Met 2 of the last 2 logged weeks'))
      const unbroken = histories([entry('2027-01-11', 12)], '2027-01-18')
      expect(unbroken).toEqual(Array(4).fill('Met last week'))
    })

    it('an at-most running total with nothing logged by its due date says how to settle it', () => {
      const limit = target({
        kind: 'reach',
        comparator: 'lte',
        aggregation: 'sum',
        value: 100,
        dueOn: '2027-01-31',
      })
      const view = buildGoalView(goal([limit]), [drinks([])], '2027-02-02', DEFAULT_UNIT_PREFS)
      expect(view.targets[0]).toMatchObject({
        status: 'no_data',
        // Entries before the goal's start (Jan 3) do not count.
        hint: 'Log 0 dated between Jan 3, 2027 and Jan 31, 2027 to count none',
      })
    })

    it("a running total with no due date of its own is settled by its milestone goal's date", () => {
      const limit = target({ kind: 'reach', comparator: 'lte', aggregation: 'sum', value: 100 })
      const milestone = { ...goal([limit]), kind: 'milestone' as const, targetDate: '2027-01-31' }
      const view = buildGoalView(milestone, [drinks([])], '2027-02-02', DEFAULT_UNIT_PREFS)
      expect(view.targets[0]?.hint).toBe(
        'Log 0 dated between Jan 3, 2027 and Jan 31, 2027 to count none',
      )
      const late = { ...milestone, targets: [{ ...limit, startsOn: '2027-01-10' }] }
      const fromStart = buildGoalView(late, [drinks([])], '2027-02-02', DEFAULT_UNIT_PREFS)
      expect(fromStart.targets[0]?.hint).toBe(
        'Log 0 dated between Jan 10, 2027 and Jan 31, 2027 to count none',
      )
    })

    it('a lenient target logged only in cut weeks points at its empty whole weeks', () => {
      const reach = target({
        kind: 'reach',
        window: 'week',
        aggregation: 'sum',
        comparator: 'lte',
        value: 600,
        dueOn: '2027-03-09',
      })
      const cut = { ...goal([reach]), startedOn: '2027-02-19' }
      const logged = drinks([entry('2027-02-19', 200), entry('2027-03-08', 100)])
      const view = buildGoalView(cut, [logged], '2027-03-15', DEFAULT_UNIT_PREFS)
      expect(view.targets[0]).toMatchObject({
        status: 'no_data',
        // The latest of its empty whole weeks.
        hint: 'Log 0 dated between Feb 28, 2027 and Mar 6, 2027 to count that week',
      })
    })

    it('a 0-5 range on max with nothing logged reads no entries, not on track at 100%', () => {
      const range = target({ kind: 'range', window: 'week', aggregation: 'max', value: 0 })
      const view = buildGoalView(
        goal([{ ...range, valueHi: 5 }]),
        [drinks([])],
        '2027-01-05',
        DEFAULT_UNIT_PREFS,
      )
      expect(view.targets[0]).toMatchObject({ status: 'no_data', progressPercent: 0 })
      expect(view.progressPercent).toBe(0)
    })

    it("an empty current week reads no entries, not last week's value as this week's", () => {
      const range = target({ kind: 'range', window: 'week', aggregation: 'max', value: 0 })
      const view = buildGoalView(
        goal([{ ...range, valueHi: 5 }]),
        [measure({ entries: [entry('2027-01-04', 3)] })],
        '2027-01-12',
        DEFAULT_UNIT_PREFS,
      )
      expect(view.targets[0]).toMatchObject({
        status: 'maintained',
        reading: 'No entries yet',
        history: 'Met last week',
      })
    })

    it('a 0 low end reads 100%, for the target and the goal', () => {
      const above = target({ kind: 'above', window: 'week', aggregation: 'sum', value: 0 })
      const view = buildGoalView(goal([above]), [drinks([])], '2027-01-05', DEFAULT_UNIT_PREFS)
      expect(view.targets[0]?.progressPercent).toBe(100)
      expect(view.progressPercent).toBe(100)
    })
  })

  it('a running at-most total fills its bar with the share used and leaves the goal % (#238)', () => {
    const limit = target({
      kind: 'reach',
      comparator: 'lte',
      aggregation: 'sum',
      value: 100,
      dueOn: '2027-02-28',
    })
    const held = target({
      id: 't2',
      measureId: 'm2',
      kind: 'above',
      window: 'week',
      aggregation: 'sum',
      value: 0,
    })
    const spend = (values: readonly number[]): OwnerMeasure =>
      measure({ entries: values.map((v, i) => entry(`2027-01-0${4 + i}`, v)) })
    const view = (values: readonly number[]): ReturnType<typeof buildGoalView> =>
      buildGoalView(
        goal([limit, held]),
        [spend(values), measure({ id: 'm2' })],
        '2027-01-12',
        DEFAULT_UNIT_PREFS,
      )
    const over = view([10, 120])
    expect(over.targets.map((t) => [t.status, t.progressPercent])).toEqual([
      ['missed', 100],
      ['maintained', 100],
    ])
    // The goal's percent is the mean of its non-limit targets only.
    expect(over).toMatchObject({ status: 'missed', progressPercent: 100 })
    const under = view([10, 80])
    expect(under.targets[0]).toMatchObject({ status: 'on_track', progressPercent: 90 })
    // Under its cap the limit counts as on track for the goal, whatever its pace.
    expect(under).toMatchObject({
      status: 'on_track',
      statusLabel: 'On track',
      progressPercent: 100,
    })
  })

  it('an at-most limit reads the share used, in a warning tone near the cap (#238)', () => {
    // "2 of 3 = 67%": a running count of at most 3.
    const cap = target({ kind: 'reach', comparator: 'lte', aggregation: 'count', value: 3 })
    const taken = (values: readonly number[]): OwnerMeasure =>
      measure({
        dimension: 'count',
        entries: values.map((v, i) => entry(`2027-01-0${4 + i}`, v)),
      })
    const read = (t: OwnerTarget, values: readonly number[]): TargetView | undefined =>
      buildGoalView(goal([t]), [taken(values)], '2027-01-12', DEFAULT_UNIT_PREFS).targets[0]
    expect(read(cap, [1, 1])).toMatchObject({
      status: 'on_track',
      progressPercent: 67,
      progressLabel: '67% used',
      nearCap: false,
    })
    expect(read(cap, [])).toMatchObject({
      status: 'no_data',
      progressPercent: 0,
      progressLabel: '0% used',
      nearCap: false,
    })
    // 80% of the cap used turns the bar to the warning tone, judged on the share
    // itself: 79.5% shows as "80% used" yet is not near the cap.
    const total = target({ kind: 'reach', comparator: 'lte', aggregation: 'sum', value: 100 })
    expect(read(total, [79])).toMatchObject({ progressPercent: 79, nearCap: false })
    expect(read(total, [79.5])).toMatchObject({
      progressPercent: 80,
      progressLabel: '80% used',
      nearCap: false,
    })
    expect(read(total, [80])).toMatchObject({ progressPercent: 80, nearCap: true })
    expect(read(total, [100])).toMatchObject({ status: 'on_track', nearCap: true })
    expect(read(total, [130])).toMatchObject({
      status: 'missed',
      progressPercent: 100,
      progressLabel: '100% used',
      nearCap: true,
    })
    // A cap of 0 is used up by anything at all.
    const none = target({ kind: 'reach', comparator: 'lte', aggregation: 'sum', value: 0 })
    expect(read(none, [0])).toMatchObject({ progressPercent: 0, nearCap: false })
    expect(read(none, [2])).toMatchObject({ status: 'missed', progressPercent: 100, nearCap: true })
  })

  it("a limit's card and its goal never disagree on whether it is under its cap (#238)", () => {
    const limit = target({
      kind: 'reach',
      comparator: 'lte',
      aggregation: 'sum',
      value: 100,
      dueOn: '2027-02-28',
    })
    const weekly = target({ kind: 'below', window: 'week', aggregation: 'sum', value: 3 })
    const bucketed = target({
      kind: 'reach',
      comparator: 'lte',
      window: 'week',
      aggregation: 'sum',
      value: 3,
    })
    const cases: readonly (readonly [OwnerTarget, readonly OwnerEntry[], string])[] = [
      [limit, [entry('2027-01-04', 10), entry('2027-01-05', 80)], 'On track'],
      [limit, [entry('2027-01-04', 120)], 'Missed'],
      [weekly, [entry('2027-01-11', 2)], 'On track'],
      [weekly, [entry('2027-01-11', 4)], 'Missed'],
      [bucketed, [entry('2027-01-05', 5), entry('2027-01-11', 1)], 'On track'],
      [bucketed, [entry('2027-01-05', 5), entry('2027-01-11', 4)], 'Missed'],
      [bucketed, [entry('2027-01-11', 2)], 'On track'],
    ]
    for (const [t, entries, word] of cases) {
      const view = buildGoalView(
        goal([t]),
        [measure({ entries })],
        '2027-01-12',
        DEFAULT_UNIT_PREFS,
      )
      expect([STATUS_LABEL[view.targets[0]?.status ?? 'no_data'], view.statusLabel]).toEqual([
        word,
        word,
      ])
    }
  })

  it('a weekly or monthly at-most target is a limit: share used this period, no goal % (#238)', () => {
    // Jan 12 is a Tuesday: its week runs Jan 10 to 16. Last week's 3 is not this week's.
    const drinks = measure({
      dimension: 'count',
      entries: [entry('2027-01-05', 3), entry('2027-01-11', 1), entry('2027-01-12', 1)],
    })
    const weekly = target({ kind: 'below', window: 'week', aggregation: 'sum', value: 3 })
    const monthly = target({
      id: 't2',
      kind: 'reach',
      comparator: 'lte',
      window: 'month',
      aggregation: 'sum',
      value: 6,
      dueOn: '2027-03-31',
    })
    const steps = target({ id: 't3', kind: 'above', window: 'entry', value: 1 })
    const view = buildGoalView(
      goal([weekly, monthly, steps]),
      [drinks],
      '2027-01-12',
      DEFAULT_UNIT_PREFS,
    )
    expect(view.targets[0]).toMatchObject({
      status: 'on_track',
      progressPercent: 67,
      progressLabel: '67% used',
      nearCap: false,
      reading: '2 of 3 this week',
    })
    // January's 5 of 6: under its cap, so on track though no month has closed yet.
    expect(view.targets[1]).toMatchObject({
      status: 'on_track',
      progressPercent: 83,
      progressLabel: '83% used',
      nearCap: true,
      reading: '5 of 6 this month',
    })
    // Only the non-limit target counts toward the goal's percent.
    expect(view.progressPercent).toBe(view.targets[2]?.progressPercent)
    const alone = buildGoalView(goal([weekly]), [drinks], '2027-01-12', DEFAULT_UNIT_PREFS)
    expect(alone.progressPercent).toBeNull()
  })

  it('a weekly at-most total reads its status, bar and reading from this week alone (#238)', () => {
    // Jan 12 is a Tuesday: its week runs Jan 10 to 16; the weekly cap is 3.
    const capped = (dueOn: string | null): OwnerTarget =>
      target({
        kind: 'reach',
        comparator: 'lte',
        window: 'week',
        aggregation: 'sum',
        value: 3,
        dueOn,
      })
    const read = (
      t: OwnerTarget,
      entries: readonly OwnerEntry[],
      today = '2027-01-12',
    ): readonly [string, TargetView | undefined] => {
      const view = buildGoalView(
        goal([t]),
        [measure({ dimension: 'count', entries: [...entries] })],
        today,
        DEFAULT_UNIT_PREFS,
      )
      return [view.statusLabel, view.targets[0]]
    }
    for (const dueOn of [null, '2027-03-31']) {
      const t = capped(dueOn)
      // Last week over, this week under: the card no longer reads last week's 5.
      expect(read(t, [entry('2027-01-05', 5), entry('2027-01-11', 1)])).toMatchObject([
        'On track',
        { status: 'on_track', progressLabel: '33% used', reading: '1 of 3 this week' },
      ])
      expect(read(t, [entry('2027-01-05', 5), entry('2027-01-11', 4)])).toMatchObject([
        'Missed',
        {
          status: 'missed',
          progressLabel: '100% used',
          nearCap: true,
          reading: '4 of 3 this week',
        },
      ])
      expect(read(t, [entry('2027-01-11', 4)])).toMatchObject([
        'Missed',
        { status: 'missed', reading: '4 of 3 this week' },
      ])
      expect(read(t, [entry('2027-01-11', 2)])).toMatchObject([
        'On track',
        { status: 'on_track', progressLabel: '67% used', reading: '2 of 3 this week' },
      ])
      // Met last week is no shield while the span runs.
      expect(read(t, [entry('2027-01-05', 2), entry('2027-01-11', 4)])).toMatchObject([
        'Missed',
        { status: 'missed', reading: '4 of 3 this week' },
      ])
      // Over in week 1, it starts week 2 afresh.
      const weeks = [entry('2027-01-05', 4), entry('2027-01-11', 1)]
      expect(read(t, weeks, '2027-01-06')[1]).toMatchObject({ status: 'missed' })
      expect(read(t, weeks)).toMatchObject(['On track', { status: 'on_track' }])
    }
    // Once its span is over, it reads the period holding its due date, empty here.
    expect(read(capped('2027-03-31'), [entry('2027-03-01', 3)], '2027-04-05')[1]).toMatchObject({
      progressPercent: 0,
      progressLabel: '0% used',
    })
  })

  it('a windowed limit over its cap is missed to the last day of its period, then starts afresh (#238)', () => {
    const over = [entry('2027-01-05', 4)]
    const weekly = target({
      kind: 'reach',
      comparator: 'lte',
      window: 'week',
      aggregation: 'sum',
      value: 3,
    })
    const below = target({ kind: 'below', window: 'week', aggregation: 'sum', value: 3 })
    const monthly = { ...weekly, window: 'month' } as const
    const word = (t: OwnerTarget, today: string): readonly [string, string | undefined] => {
      const view = buildGoalView(
        goal([t]),
        [measure({ dimension: 'count', entries: over })],
        today,
        DEFAULT_UNIT_PREFS,
      )
      return [view.statusLabel, view.targets[0]?.status]
    }
    // Sat Jan 9 closes the week of Jan 3; Sun Jan 10 opens the next.
    for (const t of [weekly, below]) {
      expect(word(t, '2027-01-09')).toEqual(['Missed', 'missed'])
      expect(word(t, '2027-01-10')).toEqual(['On track', 'on_track'])
    }
    expect(word(monthly, '2027-01-31')).toEqual(['Missed', 'missed'])
    expect(word(monthly, '2027-02-01')).toEqual(['On track', 'on_track'])
  })

  it('after its due date, a weekly limit reads the week its due date cut short (#238)', () => {
    // Due Wed Feb 3: the week of Jan 31 is cut there and never judged whole.
    const cut = target({
      kind: 'below',
      window: 'week',
      aggregation: 'sum',
      value: 3,
      dueOn: '2027-02-03',
    })
    const card = (logged: number): TargetView | undefined =>
      buildGoalView(
        goal([cut]),
        [
          measure({
            dimension: 'count',
            entries: [entry('2027-01-05', 1), entry('2027-02-01', logged)],
          }),
        ],
        '2027-02-10',
        DEFAULT_UNIT_PREFS,
      ).targets[0]
    expect(card(5)).toMatchObject({
      progressPercent: 100,
      progressLabel: '100% used',
      reading: '5 of 3 this week',
    })
    expect(card(2)).toMatchObject({
      progressPercent: 67,
      progressLabel: '67% used',
      reading: '2 of 3 this week',
    })
  })

  it('a weekly limit that has not started shows no share used (#238)', () => {
    // Its span starts on a Tuesday: the part-week before its first whole one is never judged.
    const weekly = target({
      kind: 'below',
      window: 'week',
      aggregation: 'sum',
      value: 3,
      startsOn: '2027-01-12',
    })
    const drinks = measure({ dimension: 'count', entries: [entry('2027-01-12', 3)] })
    const view = buildGoalView(goal([weekly]), [drinks], '2027-01-13', DEFAULT_UNIT_PREFS)
    expect(view.targets[0]).toMatchObject({
      status: 'upcoming',
      progressPercent: 0,
      nearCap: false,
    })
  })

  it('a goal of limits only shows no percent (#238)', () => {
    const cap = target({ kind: 'reach', comparator: 'lte', aggregation: 'sum', value: 100 })
    const spent = measure({ entries: [entry('2027-01-04', 50)] })
    expect(buildGoalView(goal([cap]), [spent], '2027-01-12', DEFAULT_UNIT_PREFS)).toMatchObject({
      status: 'on_track',
      progressPercent: null,
      targets: [{ progressPercent: 50 }],
    })
  })

  it('a running limit under its limit names the share used, the limit and the pace (#238)', () => {
    // Its engine progress reads 1 until it fails, so the card reads the share used instead.
    const limit = target({
      kind: 'reach',
      comparator: 'lte',
      aggregation: 'sum',
      value: 100,
      dueOn: '2027-02-28',
    })
    const spent = measure({ entries: [entry('2027-01-04', 10), entry('2027-01-05', 80)] })
    const view = (t: OwnerTarget, today: string): TargetView | undefined =>
      buildGoalView(goal([t]), [spent], today, DEFAULT_UNIT_PREFS).targets[0]
    // Spans Jan 3 to Feb 28 (56 days); on Jan 12 the pace line from 10 to 100 is at 24.46,
    // and the check allows 10% of the 90 km span past it: 33.46.
    // Under its cap it reads On track, pace or not: the pace shows in the reading.
    expect(view(limit, '2027-01-12')).toMatchObject({
      status: 'on_track',
      progressPercent: 90,
      progressLabel: '90% used',
      nearCap: true,
      reading: 'Now 90 km, limit 100 km; pace allows 33.46 km by today',
    })
    expect(view({ ...limit, dueOn: null }, '2027-01-12')).toMatchObject({
      status: 'on_track',
      progressLabel: '90% used',
      reading: 'Now 90 km, limit 100 km',
    })
    const over = measure({ entries: [entry('2027-01-04', 120)] })
    const gone = buildGoalView(goal([limit]), [over], '2027-01-12', DEFAULT_UNIT_PREFS)
    expect(gone.targets[0]).toMatchObject({
      status: 'missed',
      progressLabel: '100% used',
      reading: 'Now 120 km, limit 100 km',
    })
  })

  it('a running floor names the floor and the pace it needs, not "Under the limit" (#238)', () => {
    // "Lowest at least 50 kg" is lenient too: its progress reads 1 until it fails.
    const floor = target({
      kind: 'reach',
      comparator: 'gte',
      aggregation: 'min',
      value: 50,
      dueOn: '2027-02-28',
    })
    const lows = (values: readonly number[]): OwnerMeasure =>
      measure({
        dimension: 'mass',
        entries: values.map((v, i) => entry(`2027-01-0${4 + i}`, v)),
      })
    const view = (t: OwnerTarget, values: readonly number[]): TargetView | undefined =>
      buildGoalView(goal([t]), [lows(values)], '2027-01-12', DEFAULT_UNIT_PREFS).targets[0]
    // Spans Jan 3 to Feb 28 (56 days); on Jan 12 the pace line from 60 to 50 is at 58.39,
    // and the check allows 10% of the 10 kg span below it: 57.39 (mass reads to 0.1).
    expect(view(floor, [60, 55])).toMatchObject({
      status: 'behind',
      progressPercent: 100,
      progressLabel: 'Above the floor',
      nearCap: false,
      reading: 'Now 55.0 kg, floor 50.0 kg; pace needs at least 57.4 kg by today',
    })
    // On track never names a pace past the current value.
    expect(view(floor, [60, 57.5])).toMatchObject({
      status: 'on_track',
      progressLabel: 'Above the floor',
      reading: 'Now 57.5 kg, floor 50.0 kg; pace needs at least 57.4 kg by today',
    })
    expect(view({ ...floor, dueOn: null }, [60, 55])).toMatchObject({
      status: 'on_track',
      progressLabel: 'Above the floor',
      reading: 'Now 55.0 kg, floor 50.0 kg',
    })
    expect(view(floor, [60, 45])).toMatchObject({
      status: 'missed',
      progressLabel: '0% there',
      reading: 'Now 45.0 kg, floor 50.0 kg',
    })
  })

  it.each([
    [
      'a change down 5 from 70 judged by its highest',
      { kind: 'change', aggregation: 'max', value: -5, baseline: 70 },
      64,
      'Now 64.0 kg, limit 65.0 kg',
    ],
    [
      'a change up 5 from 60 judged by its lowest',
      { kind: 'change', aggregation: 'min', value: 5, baseline: 60 },
      66,
      'Now 66.0 kg, floor 65.0 kg',
    ],
    [
      'a lowest at least 50 from a baseline of 45',
      { kind: 'reach', comparator: 'gte', aggregation: 'min', value: 50, baseline: 45 },
      52,
      'Now 52.0 kg, floor 50.0 kg',
    ],
  ] as const)(
    'names no pace when the baseline already fails the threshold: %s (#238)',
    (_name, fields, value, reading) => {
      const limit = target({ ...fields, dueOn: '2027-02-28' })
      const weighed = measure({ dimension: 'mass', entries: [entry('2027-01-04', value)] })
      const [view] = buildGoalView(
        goal([limit]),
        [weighed],
        '2027-01-12',
        DEFAULT_UNIT_PREFS,
      ).targets
      expect(view?.reading).toBe(reading)
      expect(view?.status).toMatch(/^(on_track|behind)$/)
    },
  )

  it('every other target reads its percent', () => {
    const reach = target({
      kind: 'reach',
      comparator: 'gte',
      aggregation: 'sum',
      value: 100,
      baseline: 0,
    })
    const spent = measure({ entries: [entry('2027-01-04', 40)] })
    const [view] = buildGoalView(goal([reach]), [spent], '2027-01-12', DEFAULT_UNIT_PREFS).targets
    expect(view).toMatchObject({ progressPercent: 40, progressLabel: '40% there', nearCap: false })
  })

  it('a goal with no targets has no data', () => {
    expect(buildGoalView(goal([]), [], '2027-02-02', DEFAULT_UNIT_PREFS)).toMatchObject({
      status: 'no_data',
      progressPercent: null,
      targets: [],
    })
  })
})

describe('buildMeasureViews', () => {
  it('lists each measure the targets read once, in target order, with its input unit', () => {
    const views = buildMeasureViews(
      goal([
        target({ id: 't1', measureId: 'm2' }),
        target({ id: 't2', measureId: 'm1' }),
        target({ id: 't3', measureId: 'm2' }),
        target({ id: 't4', measureId: 'missing' }),
      ]),
      [
        measure({ id: 'm1', name: 'Distance', dimension: 'distance' }),
        measure({ id: 'm2', name: 'Weight', dimension: 'mass' }),
      ],
      { massUnit: 'lb', distanceUnit: 'mi' },
    )
    expect(views.map((v) => [v.id, v.name, v.inputUnit])).toEqual([
      ['m2', 'Weight', 'lb'],
      ['m1', 'Distance', 'mi'],
    ])
  })

  it('takes no unit for unconverted dimensions', () => {
    const [sleep, pages] = buildMeasureViews(
      goal([target({ id: 't1', measureId: 'm1' }), target({ id: 't2', measureId: 'm2' })]),
      [
        measure({ id: 'm1', name: 'Sleep', dimension: 'duration' }),
        measure({ id: 'm2', name: 'Reading', dimension: 'free', freeUnit: 'pages' }),
      ],
      DEFAULT_UNIT_PREFS,
    )
    expect(sleep).toMatchObject({ dimension: 'duration', inputUnit: null, freeUnit: null })
    expect(pages).toMatchObject({ dimension: 'free', inputUnit: null, freeUnit: 'pages' })
  })

  it('shows entries newest first in display units, capped, with notes', () => {
    const older = entry('2027-02-14', 18)
    const newer = { ...entry('2027-02-16', 10), note: 'Hills' }
    const many = Array.from({ length: MAX_LISTED_ENTRIES + 5 }, () => entry('2027-01-01', 1))
    const [view] = buildMeasureViews(
      goal([target({})]),
      [measure({ entries: [...many, older, newer] })],
      MILES,
    )
    expect(view?.entries).toHaveLength(MAX_LISTED_ENTRIES)
    expect(view?.totalEntries).toBe(MAX_LISTED_ENTRIES + 7)
    expect(view?.entries[0]).toEqual({
      id: newer.id,
      date: '2027-02-16',
      dateLabel: 'Feb 16, 2027',
      value: 10,
      typed: 6.21,
      amount: '6.21 mi',
      note: 'Hills',
    })
    expect(view?.entries[1]).toMatchObject({ dateLabel: 'Feb 14, 2027', amount: '11.18 mi' })
    expect(view?.entries[1]?.note).toBeNull()
  })

  it('gives each entry the stored value and the number its edit form opens with', () => {
    const typedOf = (
      m: Partial<OwnerMeasure>,
      value: number,
      prefs = DEFAULT_UNIT_PREFS,
    ): unknown => {
      const [view] = buildMeasureViews(
        goal([target({})]),
        [measure({ ...m, entries: [entry('2027-02-14', value)] })],
        prefs,
      )
      return [view?.entries[0]?.value, view?.entries[0]?.typed]
    }
    // In the owner's unit at display precision; the stored value stays exact beside it.
    expect(typedOf({ dimension: 'mass' }, 80, { massUnit: 'lb', distanceUnit: 'km' })).toEqual([
      80, 176.4,
    ])
    expect(typedOf({ dimension: 'free', freeUnit: 'pages' }, 12.345)).toEqual([12.345, 12.35])
    // Whole minutes, as the hours and minutes boxes take them.
    expect(typedOf({ dimension: 'duration' }, 450.4)).toEqual([450.4, 450])
    expect(typedOf({ dimension: 'count' }, 7)).toEqual([7, 7])
    expect(typedOf({ dimension: 'done' }, 1)).toEqual([1, 1])
  })
})

describe('buildGoalView for a milestone (design §2.5)', () => {
  const RACE_AT = new Date('2027-04-04T08:00:00Z')
  const race = (completed: boolean): NonNullable<OwnerGoal['doneEvent']> => ({
    id: 'ev1',
    title: 'Marathon',
    startAt: RACE_AT,
    endAt: null,
    allDay: false,
    completed,
  })
  const longRun = target({
    kind: 'reach',
    aggregation: 'max',
    comparator: 'gte',
    value: 32,
    dueOn: '2027-04-04',
  })
  const milestone = (doneEvent: OwnerGoal['doneEvent']): OwnerGoal => ({
    ...goal([longRun]),
    kind: 'milestone',
    targetDate: '2027-04-04',
    doneEvent,
  })
  const short = [measure({ entries: [entry('2027-02-01', 10)] })]
  const reached = [measure({ entries: [entry('2027-02-01', 33)] })]
  const view = (
    g: OwnerGoal,
    measures: OwnerMeasure[],
    today: string,
  ): ReturnType<typeof buildGoalView> => buildGoalView(g, measures, today, DEFAULT_UNIT_PREFS)

  it('carries the kind, target date and done event to the page', () => {
    expect(view(milestone(race(false)), short, '2027-02-02')).toMatchObject({
      kind: 'milestone',
      targetDate: '2027-04-04',
      doneEvent: { id: 'ev1', title: 'Marathon', startAt: RACE_AT, completed: false },
    })
    expect(view(goal([longRun]), short, '2027-02-02')).toMatchObject({
      kind: 'ongoing',
      targetDate: null,
      doneEvent: null,
    })
  })

  it('is met at 100% once the done event is completed, whatever the targets say', () => {
    expect(view(milestone(race(true)), short, '2027-02-02')).toMatchObject({
      status: 'met',
      progressPercent: 100,
    })
  })

  it('is not met by its targets alone while a done event is still pending', () => {
    expect(view(milestone(race(false)), reached, '2027-02-02').status).not.toBe('met')
  })

  it('with no done event, is met once every achievement target is', () => {
    expect(view(milestone(null), reached, '2027-02-02')).toMatchObject({
      status: 'met',
      progressPercent: 100,
    })
    // The same targets on an ongoing goal never read met as a whole.
    expect(view(goal([longRun]), reached, '2027-02-02').status).toBe('maintained')
  })

  it('is missed after its target date when not met', () => {
    expect(view(milestone(race(false)), short, '2027-04-05').status).toBe('missed')
    expect(view(milestone(race(false)), short, '2027-04-04').status).not.toBe('missed')
  })

  it('reads "Achieved" for a met milestone and keeps each other status label', () => {
    expect(view(milestone(race(true)), short, '2027-02-02').statusLabel).toBe('Achieved')
    expect(view(milestone(null), reached, '2027-02-02').statusLabel).toBe('Achieved')
    expect(view(milestone(race(false)), short, '2027-04-05').statusLabel).toBe('Missed')
    // An ongoing goal's headline is its worst target's label, as before.
    expect(view(goal([longRun]), reached, '2027-02-02').statusLabel).toBe('Maintained')
  })

  it('shows the target date with the days left until it is reached or over', () => {
    const pending = milestone(race(false))
    expect(view(pending, short, '2027-02-02').targetDateLine).toBe(
      'Target date: Apr 4, 2027 · 61 days left',
    )
    expect(view(pending, short, '2027-04-03').targetDateLine).toBe(
      'Target date: Apr 4, 2027 · 1 day left',
    )
    expect(view(pending, short, '2027-04-04').targetDateLine).toBe(
      'Target date: Apr 4, 2027 · today',
    )
    expect(view(pending, short, '2027-04-05').targetDateLine).toBe('Target date: Apr 4, 2027')
    // Achieved: nothing is left to count down.
    expect(view(milestone(race(true)), short, '2027-02-02').targetDateLine).toBe(
      'Target date: Apr 4, 2027',
    )
    expect(view(goal([longRun]), short, '2027-02-02').targetDateLine).toBeNull()
  })
})

describe('chart timeline for a milestone (checkpoint markers and the target-date line)', () => {
  const longRun = target({
    id: 't1',
    kind: 'reach',
    aggregation: 'max',
    comparator: 'gte',
    value: 32,
    dueOn: '2027-03-21',
  })
  const checkpoint = target({
    id: 't2',
    label: 'A 10 km run',
    kind: 'checkpoint',
    aggregation: 'max',
    comparator: 'gte',
    value: 10,
    dueOn: '2027-01-31',
  })
  const weekly = target({ id: 't3', kind: 'above', window: 'week', aggregation: 'sum', value: 30 })
  const runs = target({
    id: 't4',
    label: 'Ten runs',
    kind: 'checkpoint',
    aggregation: 'count',
    comparator: 'gte',
    value: 10,
    dueOn: '2027-02-28',
  })
  const other = target({
    id: 't5',
    measureId: 'm2',
    kind: 'checkpoint',
    comparator: 'lte',
    value: 80,
    dueOn: '2027-02-14',
  })
  const earlier = { ...checkpoint, id: 't6', label: 'A 5 km run', value: 5, dueOn: '2027-01-17' }
  // The database refuses a checkpoint with no due date; one that got through is not drawn.
  const undated = { ...checkpoint, id: 't7', dueOn: null }
  const marathon: OwnerGoal = {
    ...goal([longRun, checkpoint, weekly, runs, other, earlier, undated]),
    kind: 'milestone',
    targetDate: '2027-04-11',
  }
  const measures = [
    measure({ entries: [entry('2027-01-10', 6), entry('2027-02-20', 24)] }),
    measure({ id: 'm2', name: 'Weight', dimension: 'mass' }),
  ]
  const charts = (g: OwnerGoal, prefs: UnitPrefs = DEFAULT_UNIT_PREFS): ChartModel[] =>
    buildGoalView(g, measures, '2027-03-01', prefs).targets.map((t) => t.chart)

  it('spans the goal’s start to its target date and marks same-measure checkpoints', () => {
    const [chart] = charts(marathon)
    expect(chart?.timeline).toEqual({
      start: '2027-01-03',
      end: '2027-04-11',
      targetDate: '2027-04-11',
      targetDateLabel: 'Apr 11, 2027',
      checkpoints: [
        {
          date: '2027-01-17',
          dateLabel: 'Jan 17, 2027',
          label: 'A 5 km run',
          value: 5,
          amount: '5 km',
        },
        {
          date: '2027-01-31',
          dateLabel: 'Jan 31, 2027',
          label: 'A 10 km run',
          value: 10,
          amount: '10 km',
        },
      ],
    })
  })

  it('converts a checkpoint’s value to the owner’s units', () => {
    const [chart] = charts(marathon, MILES)
    expect(chart?.timeline?.checkpoints[1]).toMatchObject({ value: 6.21, amount: '6.21 mi' })
  })

  it('gives a count chart only count checkpoints, and a period chart no timeline', () => {
    const [, , bars, counted, weight] = charts(marathon)
    expect(bars?.timeline).toBeUndefined()
    expect(counted?.timeline?.checkpoints.map((c) => c.label)).toEqual(['Ten runs'])
    expect(counted?.timeline?.checkpoints[0]).toMatchObject({ value: 10, amount: '10' })
    expect(weight?.timeline?.checkpoints.map((c) => c.value)).toEqual([80])
  })

  it('marks only checkpoints with the chart’s own window and aggregation (#279)', () => {
    const total = { ...checkpoint, id: 't8', label: '100 km in all', aggregation: 'sum' as const }
    const last = { ...checkpoint, id: 't9', label: 'Last run 8 km', aggregation: 'latest' as const }
    const mixed: OwnerGoal = { ...marathon, targets: [longRun, checkpoint, total, last] }
    const [maxChart, , sumChart, latestChart] = charts(mixed)
    expect(maxChart?.timeline?.checkpoints.map((c) => c.label)).toEqual(['A 10 km run'])
    expect(sumChart?.timeline?.checkpoints.map((c) => c.label)).toEqual(['100 km in all'])
    expect(latestChart?.timeline?.checkpoints.map((c) => c.label)).toEqual(['Last run 8 km'])
  })

  it('stretches back to an entry a backdated target counts before the goal’s start', () => {
    const late = [measure({ entries: [entry('2027-01-01', 5), entry('2027-04-20', 30)] })]
    const early: OwnerGoal = {
      ...marathon,
      targets: [{ ...longRun, startsOn: '2026-12-20', dueOn: null }],
    }
    const [chart] = buildGoalView(early, late, '2027-04-21', DEFAULT_UNIT_PREFS).targets.map(
      (t) => t.chart,
    )
    expect(chart?.timeline).toMatchObject({ start: '2027-01-01', end: '2027-04-11' })
  })

  it('stretches forward to a checkpoint due after the target date', () => {
    const overdue: OwnerGoal = {
      ...marathon,
      targets: [longRun, { ...checkpoint, dueOn: '2027-04-18' }],
    }
    expect(charts(overdue)[0]?.timeline).toMatchObject({ end: '2027-04-18' })
  })

  it('has no timeline on an ongoing goal', () => {
    const [chart] = charts(goal([longRun]))
    expect(chart?.timeline).toBeUndefined()
  })
})
