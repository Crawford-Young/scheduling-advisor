import { describe, expect, it } from 'vitest'
import {
  mergeRoots,
  mergeRefusals,
  mergedTargetMatches,
  planMergeUndo,
  planSeriesMerge,
  planUndoRemake,
  suggestedMergeName,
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
    expect(refuse(ended)).toEqual(['“Old” has ended.', 'The series end on different dates.'])
    expect(refuse(merged)).toEqual(['“Gone” is already merged into another series.'])
  })

  it('refuses a series that has not started yet, and takes one that has started', () => {
    const refuse = (startsAt: Date): string[] =>
      mergeRefusals([push, source({ id: LEGS, title: 'Swim', weekdays: [FRIDAY], startsAt })], {
        now: NOW,
        googleLinked: none,
      })
    expect(refuse(LATER)).toEqual(['“Swim” hasn’t started yet. Merge it once it starts.'])
    expect(refuse(new Date(NOW.getTime() + 1))).toEqual([
      '“Swim” hasn’t started yet. Merge it once it starts.',
    ])
    expect(refuse(NOW)).toEqual([])
    expect(refuse(EARLIER)).toEqual([])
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
      'The series end on different dates.',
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
    expect(plan.deletes).toEqual([
      { id: 'i1', startAt: wednesdayLater, sourceId: PULL },
      { id: 's1', startAt: mondayLater, sourceId: PUSH },
    ])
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

describe('planUndoRemake', () => {
  const at = (day: number, hour = 9): Date => new Date(Date.UTC(2026, 2, day, hour))
  const row = (id: string, startAt: Date, sourceId = 'push') => ({ id, startAt, sourceId })
  /** Mondays 2, 9 and 16 March, made up to the 10th. */
  const push = { id: 'push', generatedThrough: at(10), slots: [at(2), at(9), at(16)] }
  const ALL = push.slots

  it('makes a row on a slot up to the mark again, and leaves the later ones to generation', () => {
    const deletes = [row('a', at(2)), row('b', at(9)), row('c', at(16))]

    expect(planUndoRemake([push], deletes, { kept: [], standing: ALL })).toEqual({
      again: [
        { sourceId: 'push', startAt: at(2), replaces: ['a'] },
        { sourceId: 'push', startAt: at(9), replaces: ['b'] },
      ],
      handedBack: [],
    })
  })

  it('makes none where a row goes back on the slot, and one for all that stand on it', () => {
    const deletes = [
      row('a', at(2)),
      row('other', at(9), 'pull'),
      row('b', at(9)),
      row('twin', at(9)),
    ]

    expect(planUndoRemake([push], deletes, { kept: [at(2)], standing: ALL }).again).toEqual([
      { sourceId: 'push', startAt: at(9), replaces: ['other', 'b', 'twin'] },
    ])
  })

  it('hands back one off its slot while every later slot has its row', () => {
    const moved = row('moved', at(2, 18))

    expect(planUndoRemake([push], [moved], { kept: [], standing: [...ALL, at(2, 18)] })).toEqual({
      again: [],
      handedBack: [moved],
    })
  })

  it('leaves one off its slot deleted when a later slot is empty: it may be from there', () => {
    const moved = row('moved', at(2, 18))

    expect(planUndoRemake([push], [moved], { kept: [], standing: [at(2), at(9)] })).toEqual({
      again: [],
      handedBack: [],
    })
  })

  it('makes nothing again for a series that never generated: all its slots are to come', () => {
    const never = { ...push, generatedThrough: null }

    expect(planUndoRemake([never], [row('a', at(2))], { kept: [], standing: ALL })).toEqual({
      again: [],
      handedBack: [],
    })
  })
})
