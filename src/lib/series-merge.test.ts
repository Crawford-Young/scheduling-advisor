import { describe, expect, it } from 'vitest'
import {
  keptMeasuresOf,
  mergeRoots,
  mergeRefusals,
  mergedTargetMatches,
  planMergeUndo,
  planSeriesMerge,
  replacedByBase,
  suggestedMergeName,
  wordList,
  type AskedMeasure,
  type MergeSourceRow,
} from './series-merge'

// Merging series (cybond-specs#57, slice 2): the pure plan. Every title and id
// here is invented.

const NOW = new Date('2026-03-02T12:00:00.000Z')
const LATER = new Date('2026-06-01T00:00:00.000Z')
const EARLIER = new Date('2026-01-05T00:00:00.000Z')
const PUSH = 'aaaaaaaa-0000-4000-8000-000000000001'
const PULL = 'aaaaaaaa-0000-4000-8000-000000000002'
const LEGS = 'aaaaaaaa-0000-4000-8000-000000000003'
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const FRIDAY = 5

function source(overrides: Partial<MergeSourceRow> = {}): MergeSourceRow {
  return {
    id: PUSH,
    title: 'Gym - push',
    description: null,
    location: 'Hall gym',
    color: 'blue',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    details: [],
    fixed: false,
    remindMinutesBefore: 15,
    usesGear: false,
    freq: 'weekly',
    weekdays: [MONDAY],
    startMinutes: 7 * 60,
    durationMin: 45,
    timeZone: 'Europe/Berlin',
    until: null,
    startsAt: null,
    dayVariants: [],
    mergedIntoId: null,
    ...overrides,
  }
}

const push = source()
const pull = source({ id: PULL, title: 'Gym - pull', weekdays: [WEDNESDAY], startMinutes: 18 * 60 })

describe('suggestedMergeName', () => {
  it('is the common prefix, cut back to a whole word and trimmed of separators', () => {
    expect(suggestedMergeName(['Gym - push', 'Gym - pull'])).toBe('Gym')
    expect(suggestedMergeName(['Morning run', 'Morning ride'])).toBe('Morning')
    expect(suggestedMergeName(['Jog Mon', 'Jog Wed', 'Jog Fri'])).toBe('Jog')
  })

  it('keeps a whole title that is the prefix of the others', () => {
    expect(suggestedMergeName(['Swim', 'Swim drills'])).toBe('Swim')
  })

  it('matches without regard to case and keeps the first spelling', () => {
    expect(suggestedMergeName(['Yoga flow', 'yoga stretch'])).toBe('Yoga')
  })

  it('falls back to the first title when nothing is shared', () => {
    expect(suggestedMergeName(['Run', 'Swim'])).toBe('Run')
    expect(suggestedMergeName(['  ', 'Swim'])).toBe('Swim')
  })

  it('is empty when no title has any text', () => {
    expect(suggestedMergeName([])).toBe('')
    expect(suggestedMergeName(['  ', ' '])).toBe('')
  })
})

describe('mergeRefusals', () => {
  const none = new Set<string>()

  it('has none for weekly series on their own days', () => {
    expect(mergeRefusals([push, pull], { now: NOW, googleLinked: none })).toEqual([])
  })

  it('refuses two series on one weekday, naming both and the day', () => {
    const legs = source({ id: LEGS, title: 'Legs', weekdays: [MONDAY, FRIDAY] })
    expect(mergeRefusals([push, pull, legs], { now: NOW, googleLinked: none })).toEqual([
      '“Gym - push” and “Legs” both fall on Monday.',
    ])
  })

  it('tells series that share a title apart by their weekdays', () => {
    const gym = source({ title: 'Gym', weekdays: [MONDAY, WEDNESDAY, FRIDAY] })
    const twin = source({ id: PULL, title: 'Gym', weekdays: [WEDNESDAY] })
    const daily = source({ id: LEGS, title: 'Gym', freq: 'daily', weekdays: null })
    expect(mergeRefusals([gym, twin, daily], { now: NOW, googleLinked: new Set([PULL]) })).toEqual([
      '“Gym” (Wednesday) comes from Google Calendar.',
      '“Gym” (Monday, Wednesday and Friday) and “Gym” (Wednesday) both fall on Wednesday.',
      '“Gym” doesn’t repeat on set weekdays.',
    ])
    expect(suggestedMergeName(['Gym', 'Gym'])).toBe('Gym')
  })

  it('refuses a series that comes from Google Calendar', () => {
    expect(mergeRefusals([push, pull], { now: NOW, googleLinked: new Set([PULL]) })).toEqual([
      '“Gym - pull” comes from Google Calendar.',
    ])
  })

  it('refuses a series that is not weekly, has no weekday, ended or was merged', () => {
    const daily = source({ id: LEGS, title: 'Stretch', freq: 'daily', weekdays: null })
    const empty = source({ id: LEGS, title: 'Empty', weekdays: [] })
    const unset = source({ id: LEGS, title: 'Unset', weekdays: null })
    const ended = source({ id: LEGS, title: 'Old', weekdays: [FRIDAY], until: NOW })
    const merged = source({ id: LEGS, title: 'Gone', weekdays: [FRIDAY], mergedIntoId: PUSH })
    const refuse = (other: MergeSourceRow): string[] =>
      mergeRefusals([push, other], { now: NOW, googleLinked: none })
    expect(refuse(daily)).toEqual(['“Stretch” doesn’t repeat on set weekdays.'])
    expect(refuse(empty)).toEqual(['“Empty” doesn’t repeat on set weekdays.'])
    expect(refuse(unset)).toEqual(['“Unset” doesn’t repeat on set weekdays.'])
    expect(refuse(ended)).toEqual([
      '“Old” has ended.',
      'The series don’t all end on the same date.',
    ])
    expect(refuse(merged)).toEqual(['“Gone” is already merged into another series.'])
  })

  describe('a series that starts later', () => {
    // NOW is Monday 2026-03-02, 13:00 in Berlin (CET, UTC+1).
    const SATURDAY = 6
    const SUNDAY = 0
    const NEW_YORK = 'America/New_York'
    const REFUSED = ['“Swim” hasn’t started yet. Merge it once it starts.']

    /** What refuses merging `Swim`, first session at `startsAt`, with a started Saturday series. */
    function refusalsFor(
      startsAt: string,
      overrides: Partial<MergeSourceRow>,
      now: Date = NOW,
    ): string[] {
      const swim = source({
        id: LEGS,
        title: 'Swim',
        startsAt: new Date(startsAt),
        ...overrides,
      })
      const started = source({
        title: 'Row',
        weekdays: [SATURDAY],
        timeZone: swim.timeZone,
      })
      return mergeRefusals([started, swim], { now, googleLinked: none })
    }

    it('is refused three weeks out: its weekday comes round before it starts', () => {
      // Friday 27 March, 07:00: the 6th, 13th and 20th come first.
      expect(refusalsFor('2026-03-27T06:00:00.000Z', { weekdays: [FRIDAY] })).toEqual(REFUSED)
    })

    it('is taken once it has started, at that very instant too', () => {
      expect(refusalsFor(EARLIER.toISOString(), { weekdays: [FRIDAY] })).toEqual([])
      expect(refusalsFor(NOW.toISOString(), { weekdays: [FRIDAY] })).toEqual([])
    })

    it('is taken when it starts later today', () => {
      expect(
        refusalsFor('2026-03-02T17:00:00.000Z', { weekdays: [MONDAY], startMinutes: 18 * 60 }),
      ).toEqual([])
    })

    it('is taken when it starts on the first of its weekdays to come round', () => {
      expect(refusalsFor('2026-03-06T06:00:00.000Z', { weekdays: [FRIDAY] })).toEqual([])
      // From Thursday 5 March to the Tuesday of the week after.
      expect(
        refusalsFor(
          '2026-03-10T06:00:00.000Z',
          { weekdays: [TUESDAY] },
          new Date('2026-03-05T12:00:00.000Z'),
        ),
      ).toEqual([])
    })

    it('is refused when it starts next week and today’s slot is still ahead', () => {
      expect(
        refusalsFor('2026-03-09T17:00:00.000Z', { weekdays: [MONDAY], startMinutes: 18 * 60 }),
      ).toEqual(REFUSED)
    })

    it('is taken when it starts next week and today’s slot is already past', () => {
      expect(refusalsFor('2026-03-09T06:00:00.000Z', { weekdays: [MONDAY] })).toEqual([])
    })

    it('is refused when today’s slot is past but next week’s still comes before its start', () => {
      expect(refusalsFor('2026-03-16T06:00:00.000Z', { weekdays: [MONDAY] })).toEqual(REFUSED)
    })

    it('counts every one of its weekdays, not only the one it starts on', () => {
      const weekdays = [TUESDAY, FRIDAY]
      // Starting Friday the 6th, Tuesday the 3rd comes first; starting Tuesday, nothing does.
      expect(refusalsFor('2026-03-06T06:00:00.000Z', { weekdays })).toEqual(REFUSED)
      expect(refusalsFor('2026-03-03T06:00:00.000Z', { weekdays })).toEqual([])
    })

    it('reads today’s slot at the weekday’s own time, not the series’', () => {
      const at = (startMinutes: number, own: number): Partial<MergeSourceRow> => ({
        weekdays: [MONDAY],
        startMinutes,
        dayVariants: [{ weekday: MONDAY, startMinutes: own }],
      })
      expect(refusalsFor('2026-03-09T17:00:00.000Z', at(7 * 60, 18 * 60))).toEqual(REFUSED)
      expect(refusalsFor('2026-03-09T06:00:00.000Z', at(18 * 60, 7 * 60))).toEqual([])
    })

    it('is taken when its first slot is in the hour the clocks skip', () => {
      // New York, Sunday 8 March: 02:30 does not exist, so the slot is 03:00 EDT, 07:00 UTC.
      const sundays = { weekdays: [SUNDAY], startMinutes: 2 * 60 + 30, timeZone: NEW_YORK }
      expect(refusalsFor('2026-03-08T07:00:00.000Z', sundays)).toEqual([])
      // A week on (02:30 EDT), the 8th comes first.
      expect(refusalsFor('2026-03-15T06:30:00.000Z', sundays)).toEqual(REFUSED)
    })

    it('is taken when its first slot is in the hour the clocks repeat, whichever one it holds', () => {
      // New York, Sunday 1 November: 01:30 is 05:30 UTC (EDT) and again 06:30 UTC (EST).
      const now = new Date('2026-10-26T12:00:00.000Z')
      const sundays = { weekdays: [SUNDAY], startMinutes: 60 + 30, timeZone: NEW_YORK }
      expect(refusalsFor('2026-11-01T05:30:00.000Z', sundays, now)).toEqual([])
      expect(refusalsFor('2026-11-01T06:30:00.000Z', sundays, now)).toEqual([])
      // A week on (01:30 EST), the 1st comes first.
      expect(refusalsFor('2026-11-08T06:30:00.000Z', sundays, now)).toEqual(REFUSED)
    })

    it('is refused two weeks out when the week ahead is an hour longer', () => {
      // New York, Wednesday 28 October, a second past 09:00 EDT. The next slot, 4 November
      // at 09:00 EST (14:00 UTC), is more than seven times 24 hours away; the start is the 11th.
      expect(
        refusalsFor(
          '2026-11-11T14:00:00.000Z',
          { weekdays: [WEDNESDAY], startMinutes: 9 * 60, timeZone: NEW_YORK },
          new Date('2026-10-28T13:00:01.000Z'),
        ),
      ).toEqual(REFUSED)
    })

    it('reads a series with no zone in UTC', () => {
      // 23:30 UTC on a Monday, already Tuesday in Berlin.
      const mondays = { weekdays: [MONDAY], startMinutes: 23 * 60 + 30, timeZone: null }
      expect(refusalsFor('2026-03-02T23:30:00.000Z', mondays)).toEqual([])
      expect(refusalsFor('2026-03-09T23:30:00.000Z', mondays)).toEqual(REFUSED)
    })

    it('is refused fifty years out', () => {
      expect(refusalsFor('2076-03-06T06:00:00.000Z', { weekdays: [FRIDAY] })).toEqual(REFUSED)
    })
  })

  it('refuses series in different time zones or ending on different dates', () => {
    const tokyo = source({
      id: PULL,
      title: 'Gym - pull',
      weekdays: [TUESDAY],
      timeZone: 'Asia/Tokyo',
    })
    expect(mergeRefusals([push, tokyo], { now: NOW, googleLinked: none })).toEqual([
      'The series are in different time zones.',
    ])
    const ending = source({ id: PULL, title: 'Gym - pull', weekdays: [TUESDAY], until: LATER })
    expect(mergeRefusals([push, ending], { now: NOW, googleLinked: none })).toEqual([
      'The series don’t all end on the same date.',
    ])
  })

  it('reads a series with no zone as UTC', () => {
    const utc = source({ timeZone: 'UTC' })
    const unset = source({ id: PULL, title: 'Gym - pull', weekdays: [TUESDAY], timeZone: null })
    expect(mergeRefusals([utc, unset], { now: NOW, googleLinked: none })).toEqual([])
  })
})

describe('planSeriesMerge', () => {
  it('makes one weekly series whose days keep each source’s own time and title', () => {
    const { target, days } = planSeriesMerge([pull, push], 'Gym')
    expect(target).toEqual({
      title: 'Gym',
      description: null,
      location: 'Hall gym',
      color: 'blue',
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      tracked: false,
      weeklyTarget: null,
      details: [],
      fixed: false,
      remindMinutesBefore: 15,
      usesGear: false,
      freq: 'weekly',
      weekdays: [MONDAY, WEDNESDAY],
      dayOfMonth: null,
      nthOrdinal: null,
      nthWeekday: null,
      month: null,
      startMinutes: 7 * 60,
      durationMin: 45,
      timeZone: 'Europe/Berlin',
      until: null,
      startsAt: null,
      importOffsetMin: 0,
      dayVariants: [
        { weekday: MONDAY, title: 'Gym - push' },
        { weekday: WEDNESDAY, title: 'Gym - pull', startMinutes: 18 * 60 },
      ],
    })
    expect(days).toEqual([
      {
        weekday: MONDAY,
        sourceId: PUSH,
        sourceTitle: 'Gym - push',
        title: 'Gym - push',
        startMinutes: 7 * 60,
        durationMin: 45,
      },
      {
        weekday: WEDNESDAY,
        sourceId: PULL,
        sourceTitle: 'Gym - pull',
        title: 'Gym - pull',
        startMinutes: 18 * 60,
        durationMin: 45,
      },
    ])
  })

  it('carries a source’s own day variants onto its days, and leaves out what matches', () => {
    const details = [{ id: 'note-1', kind: 'note' as const, text: 'Warm up', shared: false }]
    const varied = source({
      weekdays: [MONDAY, FRIDAY],
      description: 'Base',
      details,
      dayVariants: [
        { weekday: FRIDAY, title: 'Gym - push', durationMin: 30, description: null, details: [] },
      ],
    })
    const other = source({
      id: PULL,
      title: 'Gym - pull',
      weekdays: [WEDNESDAY],
      description: 'Base',
      details,
    })
    const { target, days } = planSeriesMerge([varied, other], 'Gym - push')
    expect(target.description).toBe('Base')
    expect(target.details).toEqual(details)
    expect(target.dayVariants).toEqual([
      { weekday: WEDNESDAY, title: 'Gym - pull' },
      { weekday: FRIDAY, description: null, durationMin: 30, details: [] },
    ])
    expect(days.map((day) => [day.weekday, day.durationMin])).toEqual([
      [MONDAY, 45],
      [WEDNESDAY, 45],
      [FRIDAY, 30],
    ])
  })

  it('tracks the result when any source is tracked, adding up their weekly targets', () => {
    const tracked = source({ tracked: true, weeklyTarget: 2, weekdays: [MONDAY, FRIDAY] })
    const fixed = source({ id: PULL, title: 'Gym - pull', weekdays: [WEDNESDAY], fixed: true })
    const { target } = planSeriesMerge([tracked, fixed], 'Gym')
    expect(target).toEqual(expect.objectContaining({ tracked: true, weeklyTarget: 3, fixed: true }))
    const both = planSeriesMerge([source({ usesGear: true }), pull], 'Gym').target
    expect(both).toEqual(expect.objectContaining({ weeklyTarget: null, usesGear: true }))
  })

  it('caps the summed weekly target at the largest one allowed', () => {
    const many = source({ weeklyTarget: 50 })
    expect(planSeriesMerge([many, pull], 'Gym').target.weeklyTarget).toBe(50)
  })

  it('reads a weekly series with no weekday list as having no days', () => {
    const bare = source({ id: LEGS, title: 'Legs', weekdays: null })
    expect(planSeriesMerge([push, bare], 'Gym').days.map((day) => day.sourceId)).toEqual([PUSH])
  })
})

describe('planSeriesMerge sharing: the strictest source wins', () => {
  /** Least to most strict: public < friends < busy < private. */
  const ORDER = ['public', 'friends', 'busy', 'private'] as const
  type Visibility = (typeof ORDER)[number]
  const pairs = ORDER.flatMap((a, i) => ORDER.slice(i + 1).map((b) => [a, b] as const))

  /** Two sources, the first on Monday (the base) and the second on Wednesday. */
  function mergeOf(base: Partial<MergeSourceRow>, other: Partial<MergeSourceRow>) {
    return planSeriesMerge(
      [source(base), source({ ...other, id: PULL, title: 'Gym - pull', weekdays: [WEDNESDAY] })],
      'Gym',
    )
  }

  it.each(
    pairs.flatMap(([looser, stricter]) => [
      [looser, stricter, stricter],
      [stricter, looser, stricter],
    ]),
  )('merges a %s base with a %s source as %s', (base, other, merged) => {
    const plan = mergeOf({ visibility: base as Visibility }, { visibility: other as Visibility })
    expect(plan.target.visibility).toBe(merged)
    expect(plan.sharing).toEqual({
      visibility: merged,
      locationVisible: false,
      descriptionVisible: false,
      mixed: true,
    })
  })

  it('takes the strictest of three, wherever it falls in the week', () => {
    const legs = source({ id: LEGS, title: 'Legs', weekdays: [FRIDAY], visibility: 'busy' })
    const { target } = planSeriesMerge(
      [
        legs,
        source({ visibility: 'public' }),
        source({ id: PULL, title: 'Gym - pull', weekdays: [WEDNESDAY], visibility: 'friends' }),
      ],
      'Gym',
    )
    expect(target.visibility).toBe('busy')
  })

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ])(
    'shares the place (base %s, other %s) only when every source does: %s',
    (base, other, merged) => {
      const plan = mergeOf(
        { visibility: 'public', locationVisible: base },
        { visibility: 'public', locationVisible: other },
      )
      expect(plan.target.locationVisible).toBe(merged)
      expect(plan.target.descriptionVisible).toBe(false)
      expect(plan.sharing.mixed).toBe(base !== other)
    },
  )

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ])(
    'shares the description (base %s, other %s) only when every source does: %s',
    (base, other, merged) => {
      const plan = mergeOf(
        { visibility: 'friends', descriptionVisible: base },
        { visibility: 'friends', descriptionVisible: other },
      )
      expect(plan.target.descriptionVisible).toBe(merged)
      expect(plan.target.locationVisible).toBe(false)
      expect(plan.sharing.mixed).toBe(base !== other)
    },
  )

  const UNKNOWN = 'secret' as MergeSourceRow['visibility']

  it.each([
    ['first', UNKNOWN, 'public'],
    ['last', 'public', UNKNOWN],
    ['beside a private one', UNKNOWN, 'private'],
    ['on every source', UNKNOWN, UNKNOWN],
  ] as const)('merges a level it does not know (%s) as private', (_where, base, other) => {
    const plan = mergeOf({ visibility: base }, { visibility: other })
    expect(plan.target.visibility).toBe('private')
    expect(plan.sharing.visibility).toBe('private')
    expect(plan.sharing.mixed).toBe(true)
  })

  it('merges the only source’s unknown level as private', () => {
    const plan = planSeriesMerge([source({ visibility: UNKNOWN })], 'Gym')
    expect(plan.sharing.visibility).toBe('private')
    expect(plan.sharing.mixed).toBe(true)
  })

  it('keeps the sharing the sources all have, and says it is not mixed', () => {
    const plan = mergeOf(
      { visibility: 'friends', locationVisible: true, descriptionVisible: true },
      { visibility: 'friends', locationVisible: true, descriptionVisible: true },
    )
    expect(plan.sharing).toEqual({
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: true,
      mixed: false,
    })
  })
})

describe('replacedByBase', () => {
  const none = { base: '“Gym - push”', places: [], reminders: [] }
  const legs = source({ id: LEGS, title: 'Leg day', weekdays: [FRIDAY] })

  it('names only the base when every place and reminder is its', () => {
    expect(replacedByBase([push, pull, legs])).toEqual(none)
  })

  it('names, in week order, each series whose place or reminder is not the base’s', () => {
    expect(
      replacedByBase([
        push,
        { ...pull, location: 'Pool', remindMinutesBefore: 60 },
        { ...legs, remindMinutesBefore: 30 },
      ]),
    ).toEqual({
      base: '“Gym - push”',
      places: ['“Gym - pull”'],
      reminders: ['“Gym - pull”', '“Leg day”'],
    })
  })

  it('compares with the base, not with each other', () => {
    expect(
      replacedByBase([
        push,
        { ...pull, location: 'Pool', remindMinutesBefore: 60 },
        { ...legs, location: 'Pool', remindMinutesBefore: 60 },
      ]),
    ).toEqual({
      base: '“Gym - push”',
      places: ['“Gym - pull”', '“Leg day”'],
      reminders: ['“Gym - pull”', '“Leg day”'],
    })
  })

  it('counts a blank place as no place, on either side', () => {
    expect(
      replacedByBase([
        { ...push, location: null },
        { ...pull, location: '' },
        { ...legs, location: '  ' },
      ]),
    ).toEqual(none)
    expect(
      replacedByBase([
        { ...push, location: ' ' },
        { ...pull, location: null },
      ]),
    ).toEqual(none)
    expect(replacedByBase([{ ...push, location: '' }, pull]).places).toEqual(['“Gym - pull”'])
    expect(replacedByBase([push, { ...pull, location: null }]).places).toEqual(['“Gym - pull”'])
  })

  it('tells no reminder from one at the start', () => {
    const off = { ...push, remindMinutesBefore: null }
    const atStart = { ...pull, remindMinutesBefore: 0 }
    expect(replacedByBase([off, atStart]).reminders).toEqual(['“Gym - pull”'])
    expect(
      replacedByBase([
        { ...push, remindMinutesBefore: 0 },
        { ...pull, remindMinutesBefore: null },
      ]).reminders,
    ).toEqual(['“Gym - pull”'])
    expect(replacedByBase([off, { ...pull, remindMinutesBefore: null }]).reminders).toEqual([])
  })

  it('names series that share a title with their weekdays, and one of its own title without', () => {
    const gym = { ...push, title: 'Gym', weekdays: [MONDAY, WEDNESDAY] }
    const other = { ...pull, title: 'Gym', weekdays: [TUESDAY], location: 'Pool' }
    expect(replacedByBase([gym, other, { ...legs, location: 'Pool' }])).toEqual({
      base: '“Gym” (Monday and Wednesday)',
      places: ['“Gym” (Tuesday)', '“Leg day”'],
      reminders: [],
    })
  })
})

describe('wordList', () => {
  it('joins words as a sentence lists them', () => {
    expect(wordList(['Gym'])).toBe('Gym')
    expect(wordList(['Gym', 'Pool'])).toBe('Gym and Pool')
    expect(wordList(['Gym', 'Pool', 'Track'])).toBe('Gym, Pool and Track')
  })
})

describe('keptMeasuresOf', () => {
  const sources = [push, pull, source({ id: LEGS, title: 'Leg day' })]

  /** A goal's ask for a measure, each named by its own id. */
  function ask(goalId: string, measureId: string, seriesId: string): AskedMeasure {
    return { goalId, goal: `Goal ${goalId}`, measureId, measure: `Measure ${measureId}`, seriesId }
  }

  it('names nothing when no goal is asked for two different measures', () => {
    expect(keptMeasuresOf([], sources)).toEqual([])
    expect(
      keptMeasuresOf([ask('a', '1', PUSH), ask('a', '1', PULL), ask('b', '2', PULL)], sources),
    ).toEqual([])
  })

  it('names the first measure read for each goal asked for others too, and its series', () => {
    expect(
      keptMeasuresOf(
        [
          ask('b', '2', PULL),
          ask('b', '2', PUSH),
          ask('b', '1', LEGS),
          ask('a', '1', PUSH),
          ask('a', '2', PULL),
          ask('a', '3', LEGS),
        ],
        sources,
      ),
    ).toEqual([
      { goal: 'Goal b', measure: 'Measure 2', from: '“Gym - pull”' },
      { goal: 'Goal a', measure: 'Measure 1', from: '“Gym - push”' },
    ])
  })

  it('tells goals and measures apart by id, not by name', () => {
    const named = { goal: 'Strength', measure: 'Reps' }
    expect(
      keptMeasuresOf(
        [
          { ...ask('a', '1', PUSH), ...named },
          { ...ask('a', '2', PULL), ...named },
          { ...ask('b', '3', PULL), ...named },
        ],
        sources,
      ),
    ).toEqual([{ ...named, from: '“Gym - push”' }])
  })

  it('names a series that shares its title with its weekday', () => {
    const twins = sources.map((row) => ({ ...row, title: 'Gym' }))
    expect(
      keptMeasuresOf([ask('a', '1', PULL), ask('a', '2', PUSH)], twins).map(({ from }) => from),
    ).toEqual(['“Gym” (Wednesday)'])
  })
})

describe('mergedTargetMatches', () => {
  const { target } = planSeriesMerge([push, pull], 'Gym')
  const row = { ...target, title: 'Renamed', until: null }

  it('holds while every field but the name is what the merge wrote', () => {
    expect(mergedTargetMatches(row, target)).toBe(true)
  })

  it('fails once a field is edited', () => {
    expect(mergedTargetMatches({ ...row, startMinutes: 8 * 60 }, target)).toBe(false)
    expect(mergedTargetMatches({ ...row, dayVariants: [] }, target)).toBe(false)
    expect(mergedTargetMatches({ ...row, until: LATER }, target)).toBe(false)
  })

  it('compares an end date by its instant', () => {
    const ending = { ...target, until: new Date(LATER) }
    expect(mergedTargetMatches({ ...ending, until: new Date(LATER.getTime()) }, ending)).toBe(true)
  })

  it('reads stored JSON whatever order its keys come back in', () => {
    const stored = target.dayVariants.map((variant) =>
      Object.fromEntries(Object.entries(variant).reverse()),
    )
    expect(stored).not.toEqual([])
    expect(mergedTargetMatches({ ...row, dayVariants: stored }, target)).toBe(true)
  })
})

describe('planMergeUndo', () => {
  const owners = new Map([
    [MONDAY, PUSH],
    [WEDNESDAY, PULL],
  ])
  const options = { now: NOW, timeZone: 'Europe/Berlin', owners, fallback: PUSH }
  // 2026-03-04 is a Wednesday, 2026-03-09 a Monday, both in Berlin.
  const wednesdayLater = new Date('2026-03-04T17:00:00.000Z')
  const mondayLater = new Date('2026-03-09T06:00:00.000Z')
  const mondayBefore = new Date('2026-02-23T06:00:00.000Z')

  it('reads a series with no zone in UTC', () => {
    // 23:30 UTC on Monday 2026-03-09 is already Tuesday in Berlin.
    const lateMonday = new Date('2026-03-09T23:30:00.000Z')
    const kept = { id: 'k1', startAt: lateMonday, status: 'completed' as const, checkedIn: false }
    const tuesdays = new Map([...owners, [TUESDAY, LEGS]])
    expect(
      planMergeUndo([{ ...kept, record: null }], { ...options, owners: tuesdays, timeZone: null })
        .moves,
    ).toEqual(new Map([[PUSH, ['k1']]]))
    expect(
      planMergeUndo([{ ...kept, record: null }], { ...options, owners: tuesdays }).moves,
    ).toEqual(new Map([[LEGS, ['k1']]]))
  })

  it('moves every moved event back, whatever happened to it since', () => {
    const plan = planMergeUndo(
      [
        {
          id: 'e1',
          startAt: mondayLater,
          status: 'pending',
          checkedIn: false,
          record: { kind: 'reparented', fromSeriesId: PUSH },
        },
        {
          id: 'e2',
          startAt: wednesdayLater,
          status: 'completed',
          checkedIn: true,
          record: { kind: 'reparented', fromSeriesId: PULL },
        },
      ],
      options,
    )
    expect(plan).toEqual({
      moves: new Map([
        [PUSH, ['e1']],
        [PULL, ['e2']],
      ]),
      deletes: [],
    })
  })

  it('deletes untouched upcoming rows the merged series made, and hands back the rest', () => {
    const plan = planMergeUndo(
      [
        {
          id: 'i1',
          startAt: wednesdayLater,
          status: 'pending',
          checkedIn: false,
          record: { kind: 'inserted', fromSeriesId: PULL },
        },
        {
          id: 'i2',
          startAt: wednesdayLater,
          status: 'completed',
          checkedIn: false,
          record: { kind: 'inserted', fromSeriesId: PULL },
        },
        { id: 's1', startAt: mondayLater, status: 'pending', checkedIn: false, record: null },
        { id: 's2', startAt: mondayLater, status: 'pending', checkedIn: true, record: null },
        { id: 's3', startAt: mondayBefore, status: 'pending', checkedIn: false, record: null },
        { id: 's4', startAt: null, status: 'pending', checkedIn: false, record: null },
        {
          id: 's5',
          startAt: new Date('2026-03-06T08:00:00.000Z'),
          status: 'completed',
          checkedIn: false,
          record: null,
        },
        {
          id: 'r1',
          startAt: mondayBefore,
          status: 'pending',
          checkedIn: false,
          record: { kind: 'reparented', fromSeriesId: null },
        },
      ],
      options,
    )
    expect(plan.deletes).toEqual(['i1', 's1'])
    expect(plan.moves).toEqual(
      new Map([
        [PULL, ['i2']],
        [PUSH, ['s2', 's3', 's4', 's5', 'r1']],
      ]),
    )
  })
})

describe('mergeRoots', () => {
  it('maps every series to the one it was merged up into, at any depth, itself when never merged', () => {
    const roots = mergeRoots([
      { id: 'gym', mergedIntoId: null },
      { id: 'legs', mergedIntoId: 'gym' },
      { id: 'squats', mergedIntoId: 'legs' },
      { id: 'swim' },
    ])

    expect(roots).toEqual(
      new Map([
        ['gym', 'gym'],
        ['legs', 'gym'],
        ['squats', 'gym'],
        ['swim', 'swim'],
      ]),
    )
  })

  it('stops at a parent not in the rows, and never loops on a cycle', () => {
    const roots = mergeRoots([
      { id: 'orphan', mergedIntoId: 'gone' },
      { id: 'a', mergedIntoId: 'b' },
      { id: 'b', mergedIntoId: 'a' },
    ])

    expect(roots.get('orphan')).toBe('orphan')
    expect(['a', 'b']).toContain(roots.get('a'))
    expect(['a', 'b']).toContain(roots.get('b'))
  })
})
