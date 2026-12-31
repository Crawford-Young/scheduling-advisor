import { describe, expect, it } from 'vitest'
import {
  MAX_SERIES_SLOTS,
  dayVariantsSchema,
  seriesSlotsSchema,
} from '@/lib/schemas/series-variants'
import {
  mergeRoots,
  mergeNotices,
  mergeParts,
  mergeRefusals,
  mergedSlotFor,
  mergedTargetMatches,
  mergeMark,
  planMergeUndo,
  planSeriesMerge,
  suggestedMergeName,
  type MergeMarkRow,
  type MergeSourceRow,
} from './series-merge'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import { variantAt } from '@/lib/series-slots'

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
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 7 * 60,
    durationMin: 45,
    timeZone: 'Europe/Berlin',
    until: null,
    startsAt: null,
    dayVariants: [],
    slots: [],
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
  it('refuses only a series that is already in another one', () => {
    const gone = source({ id: LEGS, title: 'Gone', weekdays: [FRIDAY], mergedIntoId: PUSH })
    const others = [
      push,
      source({ id: LEGS, freq: 'monthly', weekdays: null, until: NOW }),
      source({ id: PULL, startsAt: LATER, timeZone: 'Asia/Tokyo' }),
    ]
    expect(mergeRefusals(others)).toEqual([])
    expect(mergeRefusals([push, gone])).toEqual(['“Gone” is already merged into another series.'])
  })
})

describe('mergeNotices', () => {
  const none: ReadonlySet<string> = new Set()
  const tell = (...sources: MergeSourceRow[]): string[] =>
    mergeNotices(sources, { followed: none, now: NOW })
  const KEPT =
    'Its planned sessions stay in the merged series as they are, and no new ones are made after them.'

  it('has none for weekly series on their own days, or at two times of one', () => {
    const legs = source({ id: LEGS, weekdays: [MONDAY, FRIDAY], startMinutes: 12 * 60 })
    expect(tell(push, pull, legs)).toEqual([])
  })

  it('says that a series comes from Google Calendar and what that means after this', () => {
    expect(mergeNotices([push, pull], { followed: new Set([PULL]), now: NOW })).toEqual([
      '“Gym - pull” comes from Google Calendar. After this, Cybond is in charge of it, and later changes in Google no longer reach it. Marking it private in Google no longer makes it private here.',
    ])
  })

  it('takes a series that runs every day as one on all seven weekdays', () => {
    const daily = source({ id: LEGS, title: 'Stretch', freq: 'daily', weekdays: null })
    expect(tell(push, { ...daily, startMinutes: 21 * 60 })).toEqual([])
    expect(tell(daily, { ...daily, id: PULL, title: 'Read' })).toEqual([
      '“Read” and “Stretch” both start at the same time every day. New sessions there are made for “Read” only.',
    ])
  })

  it('names two series that start together, their days, and which one stays', () => {
    const legs = source({ id: LEGS, title: 'Legs', weekdays: [MONDAY, FRIDAY] })
    expect(tell(push, pull, legs)).toEqual([
      '“Gym - push” and “Legs” both start at the same time on Monday. New sessions there are made for “Gym - push” only.',
    ])
    const both = source({ weekdays: [MONDAY, FRIDAY] })
    expect(tell(both, legs)).toEqual([
      '“Gym - push” and “Legs” both start at the same time on Monday and Friday. New sessions there are made for “Gym - push” only.',
    ])
  })

  it('reads the start of a variant, and of an extra time, for that', () => {
    const legs = source({
      id: LEGS,
      title: 'Legs',
      weekdays: [MONDAY, WEDNESDAY],
      startMinutes: 12 * 60,
      dayVariants: [{ weekday: MONDAY, startMinutes: 7 * 60 }],
      slots: [{ slot: 3, startMinutes: 18 * 60, durationMin: 20 }],
    })
    expect(tell(push, pull, legs)).toEqual([
      '“Gym - push” and “Legs” both start at the same time on Monday. New sessions there are made for “Gym - push” only.',
      '“Legs” and “Gym - pull” both start at the same time on Wednesday. New sessions there are made for “Legs” only.',
    ])
  })

  it('says that a rule which is not weekdays keeps its planned sessions and makes no more', () => {
    const monthly = source({ id: LEGS, title: 'Stretch', freq: 'monthly', weekdays: null })
    expect(tell(push, monthly)).toEqual([
      `“Stretch” repeats every month, not on set weekdays. ${KEPT}`,
    ])
    expect(tell(push, { ...monthly, freq: 'yearly' })).toEqual([
      `“Stretch” repeats every year, not on set weekdays. ${KEPT}`,
    ])
    expect(tell(push, source({ id: LEGS, title: 'Empty', weekdays: [] }))).toEqual([
      `“Empty” doesn’t repeat on set weekdays. ${KEPT}`,
    ])
  })

  it('keeps the first one’s rule when none is on set weekdays', () => {
    const monthly = source({ id: LEGS, title: 'Stretch', freq: 'monthly', weekdays: null })
    const later = { ...monthly, id: PULL, title: 'Clean', startMinutes: 20 * 60 }
    expect(tell(later, monthly)).toEqual([
      'The merged series repeats as “Stretch” does.',
      `“Clean” repeats every month, not on set weekdays. ${KEPT}`,
    ])
  })

  it('says the same of a series that needs more times than one can hold', () => {
    const slots = Array.from({ length: MAX_SERIES_SLOTS }, (_, i) => ({
      slot: i + 1,
      startMinutes: 13 * 60 + i,
      durationMin: 1,
    }))
    const full = source({ id: LEGS, title: 'Legs', startMinutes: 12 * 60, slots })
    expect(tell(push, full)).toEqual([
      `“Legs” has more times a day than the merged series can still hold. ${KEPT}`,
    ])
  })

  it('says the same of a series in another time zone, one with none being in UTC', () => {
    const tokyo = source({ id: PULL, title: 'Tokyo', weekdays: [TUESDAY], timeZone: 'Asia/Tokyo' })
    expect(tell(push, tokyo)).toEqual([`“Tokyo” is in another time zone. ${KEPT}`])
    expect(tell(source({ timeZone: 'UTC' }), { ...tokyo, timeZone: null })).toEqual([])
  })

  it('says that an ended series brings its past and not its days', () => {
    const ended = source({ id: LEGS, title: 'Old', weekdays: [FRIDAY], until: NOW })
    expect(tell(push, ended)).toEqual([
      '“Old” has ended. Its past sessions count toward the merged series, and its days don’t join.',
    ])
    expect(tell({ ...push, until: EARLIER }, ended)).toEqual([
      'These series have all ended, so the merged one makes no new sessions.',
    ])
  })

  it('says that a series which has not started yet can start earlier', () => {
    const swim = (startsAt: Date): string[] =>
      tell(push, source({ id: LEGS, title: 'Swim', weekdays: [FRIDAY], startsAt }))
    const early = [
      '“Swim” hasn’t started yet. In the merged series its days can come before its own start.',
    ]
    expect(swim(LATER)).toEqual(early)
    expect(swim(new Date(NOW.getTime() + 1))).toEqual(early)
    expect(swim(NOW)).toEqual([])
  })

  it('says which end the merged series has when they differ', () => {
    const ending = source({ id: PULL, title: 'Gym - pull', weekdays: [TUESDAY], until: LATER })
    expect(tell(push, ending)).toEqual([
      'The series end on different dates. The merged series has no end date. The days of a series that ends sooner can stop at its own end, then start again later.',
    ])
    const sooner = { ...push, until: new Date(LATER.getTime() - 1) }
    expect(tell(sooner, ending)).toEqual([
      'The series end on different dates. The merged series runs to the latest one. The days of a series that ends sooner can stop at its own end, then start again later.',
    ])
    expect(tell(ending, { ...push, until: LATER })).toEqual([])
  })
})

describe('mergeParts', () => {
  const ids = (rows: readonly MergeSourceRow[]): string[] => rows.map((row) => row.id)

  it('joins what can run as one weekly rule, and sets the others aside', () => {
    const monthly = source({ id: LEGS, freq: 'monthly', weekdays: null })
    const ended = source({ id: PULL, until: EARLIER })
    const parts = mergeParts([monthly, ended, push], NOW)
    expect([ids(parts.joined), ids(parts.kept), ids(parts.ended)]).toEqual([[PUSH], [LEGS], [PULL]])
    // Undo reads it at the merge, when the series had not ended yet.
    expect(ids(mergeParts([ended, push], new Date(0)).joined)).toEqual([PUSH, PULL])
  })

  it('plans the merged series from the joined ones, held to the strictest of them all', () => {
    const monthly = source({
      id: LEGS,
      freq: 'monthly',
      weekdays: null,
      dayOfMonth: 1,
      weeklyTarget: 3,
      fixed: true,
      tracked: true,
      visibility: 'busy',
    })
    const open = source({ visibility: 'public', until: LATER })
    const { target, baseId, kept } = planSeriesMerge([monthly, open], 'Gym', { at: NOW })
    expect([...kept]).toEqual([LEGS])
    expect(baseId).toBe(PUSH)
    expect(target).toMatchObject({
      freq: 'weekly',
      weekdays: [MONDAY],
      dayOfMonth: null,
      until: LATER,
      visibility: 'busy',
      weeklyTarget: null,
      fixed: false,
      tracked: true,
    })
  })

  it('takes the first one’s whole rule when none is on set weekdays', () => {
    const monthly = source({ id: LEGS, freq: 'monthly', weekdays: null, dayOfMonth: 4 })
    const yearly = source({
      id: PULL,
      freq: 'yearly',
      weekdays: null,
      month: 5,
      dayOfMonth: 4,
      startMinutes: 20 * 60,
    })
    const { target, days, slots, kept } = planSeriesMerge([yearly, monthly], 'Bills', { at: NOW })
    expect(target).toMatchObject({
      title: 'Bills',
      freq: 'monthly',
      weekdays: null,
      dayOfMonth: 4,
      startMinutes: 7 * 60,
      dayVariants: [],
      slots: [],
    })
    expect([days, slots, [...kept]]).toEqual([[], [], [PULL]])
  })

  it('leaves out a time another series already has on that day, under a number of its own', () => {
    const legs = source({ id: LEGS, title: 'Legs', weekdays: [MONDAY, FRIDAY] })
    const { target, slots, days } = planSeriesMerge([push, legs], 'Gym', { at: NOW, firstSlot: 5 })
    expect(target.weekdays).toEqual([MONDAY, FRIDAY])
    expect(target.slots).toEqual([])
    expect(days.map((day) => [day.weekday, day.sourceId])).toEqual([
      [MONDAY, PUSH],
      [FRIDAY, LEGS],
    ])
    expect(slots).toEqual([
      { sourceId: LEGS, ownSlot: BASE_SLOT, slot: 5, baseDays: [FRIDAY], lostDays: [MONDAY] },
    ])
    const at = (weekday: number): number =>
      mergedSlotFor(slots, { sourceId: LEGS, slot: BASE_SLOT, weekday })
    expect([at(MONDAY), at(FRIDAY)]).toEqual([5, BASE_SLOT])
  })

  it('numbers the times it leaves out after those it keeps', () => {
    const legs = source({ id: LEGS, title: 'Legs' })
    const noon = source({ id: PULL, title: 'Noon', startMinutes: 12 * 60 })
    const { target, slots } = planSeriesMerge([push, legs, noon], 'Gym', { at: NOW })
    expect(target.slots.map((slot) => slot.slot)).toEqual([1])
    expect(slots.map(({ sourceId, slot }) => [sourceId, slot])).toEqual([
      [PULL, 1],
      [LEGS, 2],
    ])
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
      slots: [],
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
        description: null,
      },
      {
        weekday: WEDNESDAY,
        sourceId: PULL,
        sourceTitle: 'Gym - pull',
        title: 'Gym - pull',
        startMinutes: 18 * 60,
        durationMin: 45,
        description: null,
      },
    ])
  })

  // The preview shows these: each must be what the merged series gives that day.
  it('gives each day the description the merged series keeps on it', () => {
    const early = source({
      weekdays: [MONDAY, FRIDAY],
      description: 'Bench',
      dayVariants: [{ weekday: FRIDAY, description: null }],
    })
    const late = source({
      id: PULL,
      title: 'Gym - pull',
      weekdays: [WEDNESDAY, MONDAY],
      startMinutes: 18 * 60,
      description: 'Rows',
      dayVariants: [{ weekday: WEDNESDAY, description: 'Deadlifts' }],
    })

    const { target, days } = planSeriesMerge([late, early], 'Gym')

    expect(days.map((day) => [day.weekday, day.sourceId, day.description])).toEqual([
      [MONDAY, PUSH, 'Bench'],
      [MONDAY, PULL, 'Rows'],
      [WEDNESDAY, PULL, 'Deadlifts'],
      [FRIDAY, PUSH, null],
    ])
    for (const day of days) {
      // Only Monday is shared, so only the later series' Monday is an extra time.
      const extra = day.weekday === MONDAY && day.sourceId === PULL
      const slot = extra ? target.slots[0]!.slot : BASE_SLOT
      const variant = variantAt(target.dayVariants, day.weekday, slot)
      const kept = variant?.description !== undefined ? variant.description : target.description
      expect(day.description).toBe(kept)
    }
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

  it('puts a series that runs every day on all seven weekdays, first in week order', () => {
    const daily = source({ id: LEGS, title: 'Legs', freq: 'daily', weekdays: null })
    const plan = planSeriesMerge([pull, daily], 'Gym')
    expect(plan.baseId).toBe(LEGS)
    expect(plan.target.freq).toBe('weekly')
    expect(plan.target.weekdays).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(plan.days.filter((day) => day.sourceId === LEGS).map((day) => day.weekday)).toEqual([
      0, 1, 2, 3, 4, 5, 6,
    ])
  })

  it('reads a weekly series with no weekday list as having no days', () => {
    const bare = source({ id: LEGS, title: 'Legs', weekdays: null })
    expect(planSeriesMerge([push, bare], 'Gym').days.map((day) => day.sourceId)).toEqual([PUSH])
  })
})

// cybond-specs#58: a weekday two series share holds both, the first at the
// merged series' own time and the rest at extra ones.
describe('planSeriesMerge: a weekday two series share', () => {
  const NOON = 12 * 60
  /** Monday (which push has at 07:00) and Tuesday (its own), at noon. */
  const legs = source({
    id: LEGS,
    title: 'Legs',
    description: 'Slow',
    weekdays: [MONDAY, TUESDAY],
    startMinutes: NOON,
    durationMin: 60,
  })

  it('gives the first series the own time and the other an extra one, on that weekday alone', () => {
    const { target, days, slots, baseOwners, baseId } = planSeriesMerge([legs, push], 'Gym')

    expect(target.weekdays).toEqual([MONDAY, TUESDAY])
    expect(target.slots).toEqual([
      { slot: 1, startMinutes: NOON, durationMin: 60, title: 'Legs', weekdays: [MONDAY] },
    ])
    expect(target.dayVariants).toEqual([
      { weekday: MONDAY, title: 'Gym - push' },
      { weekday: MONDAY, slot: 1, description: 'Slow' },
      {
        weekday: TUESDAY,
        title: 'Legs',
        description: 'Slow',
        startMinutes: NOON,
        durationMin: 60,
      },
    ])
    expect(days.map((day) => [day.weekday, day.sourceId, day.startMinutes])).toEqual([
      [MONDAY, PUSH, 7 * 60],
      [MONDAY, LEGS, NOON],
      [TUESDAY, LEGS, NOON],
    ])
    expect(slots).toEqual([{ sourceId: LEGS, ownSlot: 0, slot: 1, baseDays: [TUESDAY] }])
    expect([...baseOwners]).toEqual([
      [MONDAY, PUSH],
      [TUESDAY, LEGS],
    ])
    expect(baseId).toBe(PUSH)
  })

  it('passes the schema the series form is checked by', () => {
    const { target } = planSeriesMerge([legs, push], 'Gym')
    expect(seriesSlotsSchema.safeParse(target.slots).success).toBe(true)
    expect(dayVariantsSchema.safeParse(target.dayVariants).success).toBe(true)
  })

  it('numbers the same whatever order the series come in, from the number given', () => {
    const swim = source({ id: PULL, title: 'Swim', startMinutes: 15 * 60 })
    const plan = planSeriesMerge([swim, legs, push], 'Gym', { firstSlot: 4 })
    expect(planSeriesMerge([push, legs, swim], 'Gym', { firstSlot: 4 })).toEqual(plan)
    expect(plan.target.slots.map(({ slot, title }) => [slot, title])).toEqual([
      [4, 'Legs'],
      [5, 'Swim'],
    ])
  })

  it('takes the lower id first when two start on the same day and minute', () => {
    const later = source({ id: PULL, dayVariants: [{ weekday: MONDAY, startMinutes: NOON }] })
    expect(planSeriesMerge([later, push], 'Gym').baseId).toBe(PUSH)
    expect(planSeriesMerge([push, later], 'Gym').baseId).toBe(PUSH)
  })

  it('leaves the weekdays off an extra time that runs every day of the week it makes', () => {
    const { target } = planSeriesMerge([push, source({ id: LEGS, startMinutes: NOON })], 'Gym')
    expect(target.slots).toEqual([
      { slot: 1, startMinutes: NOON, durationMin: 45, title: 'Gym - push' },
    ])
  })

  it('carries a series’ own extra times, renumbered, with their variants', () => {
    const twice = source({
      id: LEGS,
      title: 'Legs',
      weekdays: [WEDNESDAY, FRIDAY],
      slots: [{ slot: 5, startMinutes: 18 * 60, durationMin: 20, weekdays: [FRIDAY] }],
      dayVariants: [{ weekday: FRIDAY, slot: 5, title: 'Late legs', startMinutes: 19 * 60 }],
    })
    const { target, slots } = planSeriesMerge([push, twice], 'Gym')
    expect(target.slots).toEqual([
      { slot: 1, startMinutes: 18 * 60, durationMin: 20, title: 'Legs', weekdays: [FRIDAY] },
    ])
    expect(target.dayVariants).toContainEqual({
      weekday: FRIDAY,
      slot: 1,
      title: 'Late legs',
      startMinutes: 19 * 60,
    })
    expect(slots).toEqual([{ sourceId: LEGS, ownSlot: 5, slot: 1, baseDays: [] }])
  })

  it('counts every session toward the weekly target', () => {
    const tracked = source({ tracked: true, weeklyTarget: 2 })
    const twice = { ...legs, slots: [{ slot: 1, startMinutes: 18 * 60, durationMin: 20 }] }
    expect(planSeriesMerge([tracked, twice], 'Gym').target.weeklyTarget).toBe(6)
  })

  it('says which time of the merged series an event of a source is for', () => {
    const { slots } = planSeriesMerge([legs, push], 'Gym', { firstSlot: 3 })
    const at = (sourceId: string, slot: number, weekday: number): number =>
      mergedSlotFor(slots, { sourceId, slot, weekday })
    expect(at(LEGS, 0, MONDAY)).toBe(3)
    expect(at(LEGS, 0, TUESDAY)).toBe(0)
    expect(at(PUSH, 0, MONDAY)).toBe(0)
    // Moved by hand onto a day its series does not run: still not the own time.
    expect(at(LEGS, 0, FRIDAY)).toBe(3)
    // Kept from a time since removed: the number stays.
    expect(at(LEGS, 2, MONDAY)).toBe(2)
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

describe('mergeMark', () => {
  const HORIZON = new Date('2026-04-27T12:00:00.000Z')
  const AHEAD = new Date('2026-05-20T00:00:00.000Z')
  const row = (until: Date | null, generatedThrough: Date | null): MergeMarkRow => ({
    until,
    generatedThrough,
  })

  it.each([
    ['eight weeks on, a source behind it', [row(null, NOW), row(null, null)], HORIZON],
    ['the furthest source’s own mark', [row(null, NOW), row(null, AHEAD)], AHEAD],
    ['the last end when each source ends before', [row(NOW, NOW), row(EARLIER, NOW)], NOW],
  ])('is %s', (_name, rows, mark) => {
    expect(mergeMark(rows, NOW)).toEqual(mark)
  })
})

describe('planMergeUndo', () => {
  const owners = new Map([
    [MONDAY, PUSH],
    [WEDNESDAY, PULL],
  ])
  const options = { now: NOW, timeZone: 'Europe/Berlin', owners, slots: [], fallback: PUSH }
  // 2026-03-04 is a Wednesday, 2026-03-09 a Monday, both in Berlin.
  const wednesdayLater = new Date('2026-03-04T17:00:00.000Z')
  const mondayLater = new Date('2026-03-09T06:00:00.000Z')
  const mondayBefore = new Date('2026-02-23T06:00:00.000Z')

  it('reads a series with no zone in UTC', () => {
    // 23:30 UTC on Monday 2026-03-09 is already Tuesday in Berlin.
    const lateMonday = new Date('2026-03-09T23:30:00.000Z')
    const kept = {
      id: 'k1',
      startAt: lateMonday,
      status: 'completed' as const,
      checkedIn: false,
      seriesSlot: 0,
    }
    const tuesdays = new Map([...owners, [TUESDAY, LEGS]])
    expect(
      planMergeUndo([{ ...kept, record: null }], { ...options, owners: tuesdays, timeZone: null })
        .moves,
    ).toEqual(new Map([[PUSH, ['k1']]]))
    expect(
      planMergeUndo([{ ...kept, record: null }], { ...options, owners: tuesdays }).moves,
    ).toEqual(new Map([[LEGS, ['k1']]]))
  })

  it('hands a kept event of an extra time to the series that time came from', () => {
    const kept = { startAt: mondayLater, status: 'completed' as const, checkedIn: false }
    const slots = [{ sourceId: LEGS, ownSlot: 0, slot: 1, baseDays: [] }]
    const events = [
      { ...kept, id: 'k1', seriesSlot: 1, record: null },
      { ...kept, id: 'k0', seriesSlot: 0, record: null },
    ]
    expect(planMergeUndo(events, { ...options, slots }).moves).toEqual(
      new Map([
        [LEGS, ['k1']],
        [PUSH, ['k0']],
      ]),
    )
  })

  it('moves every moved event back, whatever happened to it since', () => {
    const plan = planMergeUndo(
      [
        {
          id: 'e1',
          startAt: mondayLater,
          status: 'pending',
          checkedIn: false,
          seriesSlot: 0,
          record: { kind: 'reparented', fromSeriesId: PUSH },
        },
        {
          id: 'e2',
          startAt: wednesdayLater,
          status: 'completed',
          checkedIn: true,
          seriesSlot: 0,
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
          seriesSlot: 0,
          record: { kind: 'inserted', fromSeriesId: PULL },
        },
        {
          id: 'i2',
          startAt: wednesdayLater,
          status: 'completed',
          checkedIn: false,
          seriesSlot: 0,
          record: { kind: 'inserted', fromSeriesId: PULL },
        },
        {
          id: 's1',
          startAt: mondayLater,
          status: 'pending',
          checkedIn: false,
          seriesSlot: 0,
          record: null,
        },
        {
          id: 's2',
          startAt: mondayLater,
          status: 'pending',
          checkedIn: true,
          seriesSlot: 0,
          record: null,
        },
        {
          id: 's3',
          startAt: mondayBefore,
          status: 'pending',
          checkedIn: false,
          seriesSlot: 0,
          record: null,
        },
        {
          id: 's4',
          startAt: null,
          status: 'pending',
          checkedIn: false,
          seriesSlot: 0,
          record: null,
        },
        {
          id: 's5',
          startAt: new Date('2026-03-06T08:00:00.000Z'),
          status: 'completed',
          checkedIn: false,
          seriesSlot: 0,
          record: null,
        },
        {
          id: 'r1',
          startAt: mondayBefore,
          status: 'pending',
          checkedIn: false,
          seriesSlot: 0,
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
