import { describe, expect, it } from 'vitest'
import {
  MAX_SERIES_SLOTS,
  dayVariantsSchema,
  seriesSlotsSchema,
} from '@/lib/schemas/series-variants'
import {
  isFinished,
  mergeNotices,
  mergeParts,
  mergeRoots,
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
    generatedThrough: LATER,
    importFrom: null,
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
  it('has none for weekly series on their own days, or at two times of one', () => {
    const legs = source({ id: LEGS, weekdays: [MONDAY, FRIDAY], startMinutes: 12 * 60 })
    expect(mergeRefusals([push, pull, legs], NOW)).toEqual([])
  })

  it('refuses a series that is already in another one', () => {
    const gone = source({ id: LEGS, title: 'Gone', weekdays: [FRIDAY], mergedIntoId: PUSH })
    expect(mergeRefusals([push, gone], NOW)).toEqual([
      '“Gone” is already merged into another series.',
    ])
  })

  it('refuses two series that start together on one weekday, naming both and the day', () => {
    const legs = source({ id: LEGS, title: 'Legs', weekdays: [MONDAY, FRIDAY] })
    expect(mergeRefusals([push, pull, legs], NOW)).toEqual([
      '“Gym - push” and “Legs” both start at the same time on Monday.',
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
    expect(mergeRefusals([push, pull, legs], NOW)).toEqual([
      '“Gym - push” and “Legs” both start at the same time on Monday.',
      '“Legs” and “Gym - pull” both start at the same time on Wednesday.',
    ])
  })

  it('names every day two series start together on in one sentence', () => {
    const daily = { freq: 'daily' as const, weekdays: null }
    const walk = source({ id: PUSH, title: 'Walk', ...daily })
    const read = source({ id: PULL, title: 'Read', ...daily })
    const swim = source({ id: PULL, title: 'Swim', weekdays: [MONDAY, WEDNESDAY, FRIDAY] })
    expect(mergeRefusals([walk, read], NOW)).toEqual([
      '“Walk” and “Read” both start at the same time every day.',
    ])
    expect(mergeRefusals([walk, swim], NOW)).toEqual([
      '“Walk” and “Swim” both start at the same time on Monday, Wednesday and Friday.',
    ])
  })

  it('takes two that start together when one of them is kept aside', () => {
    const ended = source({ id: LEGS, title: 'Legs', until: NOW })
    expect(mergeRefusals([push, ended], NOW)).toEqual([])
  })
})

describe('mergeParts', () => {
  const ids = (rows: readonly MergeSourceRow[]): string[] => rows.map((row) => row.id)
  const parts = (...sources: MergeSourceRow[]): string[][] => {
    const { joined, aside } = mergeParts(sources, NOW)
    return [ids(joined), ids(aside)]
  }

  it('joins every series on set weekdays, one that has not started yet too', () => {
    const swim = source({ id: LEGS, weekdays: [FRIDAY], startsAt: LATER })
    expect(parts(swim, pull, push)).toEqual([[PUSH, PULL, LEGS], []])
  })

  it('joins one that runs every day as one on all seven weekdays', () => {
    const daily = source({ id: LEGS, freq: 'daily', weekdays: null, startMinutes: 20 * 60 })
    expect(parts(push, daily)).toEqual([[LEGS, PUSH], []])
  })

  it('keeps one aside that is not on set weekdays, or is in another zone', () => {
    const monthly = source({ id: LEGS, freq: 'monthly', weekdays: null })
    expect(parts(monthly, push)).toEqual([[PUSH], [LEGS]])
    const tokyo = source({ id: PULL, weekdays: [TUESDAY], timeZone: 'Asia/Tokyo' })
    expect(parts(tokyo, push)).toEqual([[PUSH], [PULL]])
  })

  it('reads a series with no zone as UTC', () => {
    const unset = source({ id: PULL, weekdays: [TUESDAY], timeZone: null })
    expect(parts(source({ timeZone: 'UTC' }), unset)).toEqual([[PUSH, PULL], []])
  })

  it('keeps one aside that needs more extra times than a series holds', () => {
    const slots = Array.from({ length: MAX_SERIES_SLOTS }, (_, i) => ({
      slot: i + 1,
      startMinutes: 13 * 60 + i,
      durationMin: 1,
    }))
    const full = source({ id: LEGS, title: 'Legs', startMinutes: 12 * 60, slots })
    expect(parts(push, full)).toEqual([[PUSH], [LEGS]])
  })

  it('keeps one aside that has ended, whatever its rule', () => {
    expect(parts(source({ until: NOW }), pull)).toEqual([[PULL], [PUSH]])
    const monthly = source({ id: LEGS, freq: 'monthly', weekdays: null })
    expect(parts(source({ until: NOW }), monthly)).toEqual([[LEGS], [PUSH]])
  })

  it('takes the one that ends last when all are finished', () => {
    const last = source({ id: PULL, weekdays: [FRIDAY], until: NOW })
    const first = source({ id: LEGS, weekdays: [WEDNESDAY], until: EARLIER })
    expect(parts(source({ until: EARLIER }), last, first)).toEqual([[PULL], [PUSH, LEGS]])
  })
})

describe('mergeNotices: what the person is told before they confirm', () => {
  const MARKED: MergeSourceRow['importFrom'] = []
  const walk = source({ id: LEGS, title: 'Walk', importFrom: MARKED, weekdays: [FRIDAY] })
  const bills = source({ id: PULL, title: 'Bills', freq: 'monthly', weekdays: null, dayOfMonth: 5 })
  const notices = (sources: readonly MergeSourceRow[], ...google: string[]) =>
    mergeNotices(sources, { at: NOW, google: new Set(google) })
  const IN_CHARGE =
    '“Walk” came from Google Calendar. Cybond is in charge of it from now on, so later changes in Google no longer reach it.'
  const PRIVATE = 'Marking it private in Google no longer makes it private here.'
  const CY = 'Cy won’t see the merged series unless it looks at your calendar.'

  it('is nothing for two of the person’s own', () => {
    expect(notices([push, pull])).toEqual([])
  })

  it('is three lines for one from Google', () => {
    expect(notices([walk, push], LEGS)).toEqual([IN_CHARGE, PRIVATE, CY])
  })

  it('names two from Google in one line', () => {
    const swim = source({ title: 'Swim', importFrom: MARKED })
    expect(notices([walk, swim], LEGS, PUSH)).toEqual([
      '“Swim” and “Walk” came from Google Calendar. Cybond is in charge of them from now on, so later changes in Google no longer reach them.',
      'Marking them private in Google no longer makes them private here.',
      CY,
    ])
  })

  it('names one title once, for two parts of one series', () => {
    const later = source({ title: 'Walk', importFrom: MARKED })
    expect(notices([walk, later], LEGS, PUSH)).toEqual([IN_CHARGE, PRIVATE, CY])
  })

  it('tells of Cy alone for a merged series that holds one from Google', () => {
    expect(notices([walk, push])).toEqual([CY])
  })

  it('adds a line for one that repeats on no set weekday', () => {
    expect(notices([bills, push])).toEqual([
      '“Bills” repeats every month, not on set weekdays. Its planned sessions come along, and no new ones are made after them.',
    ])
    expect(notices([{ ...bills, freq: 'yearly', month: 3 }, push])).toEqual([
      '“Bills” repeats every year, not on set weekdays. Its planned sessions come along, and no new ones are made after them.',
    ])
    expect(notices([{ ...bills, importFrom: MARKED }, push], PULL).at(-1)).toBe(
      '“Bills” repeats every month, not on set weekdays. Its planned sessions come along, and no new ones are made after them, even if Google adds a later part.',
    )
  })

  it('says why for one in another time zone, and one with too many times', () => {
    const away = { ...pull, timeZone: 'Asia/Tokyo' }
    expect(notices([push, away])).toEqual([
      '“Gym - pull” is in another time zone. Its planned sessions come along, and no new ones are made after them.',
    ])
    const slots = Array.from({ length: MAX_SERIES_SLOTS }, (_, index) => ({
      slot: index + 2,
      startMinutes: index,
      durationMin: 1,
    }))
    expect(notices([push, { ...pull, weekdays: [MONDAY], slots }])).toEqual([
      '“Gym - pull” has more times a day than fit in. Its planned sessions come along, and no new ones are made after them.',
    ])
  })

  it('says whose pattern runs when none is on set weekdays', () => {
    const rent = { ...bills, id: LEGS, title: 'Rent', dayOfMonth: 9 }
    expect(notices([bills, rent])).toEqual([
      'The merged series repeats as “Bills” does.',
      '“Rent” repeats every month, not on set weekdays. Its planned sessions come along, and no new ones are made after them.',
    ])
  })

  it('says when the merged series goes on past the end of one', () => {
    // 23:59 in Berlin, the evening before in UTC.
    const until = new Date('2026-09-30T21:59:00.000Z')
    const goesOn = 'The merged series goes on after that.'
    expect(notices([push, { ...pull, until }])).toEqual([
      `“Gym - pull” ends on Sep 30, 2026. ${goesOn}`,
    ])
    expect(notices([push, { ...walk, until }], LEGS)).toEqual([
      IN_CHARGE,
      PRIVATE,
      CY,
      `“Walk” ends on Sep 30, 2026 in Google. ${goesOn}`,
    ])
    expect(
      notices([
        { ...push, until },
        { ...pull, until },
      ]),
    ).toEqual([])
  })

  it('has no line of its own for one that has made every session up to its end', () => {
    const until = new Date('2026-04-01T00:00:00.000Z')
    expect(notices([push, { ...walk, until }], LEGS)).toEqual([IN_CHARGE, PRIVATE, CY])
  })

  it('has nothing to say when all have ended', () => {
    expect(
      notices([
        { ...push, until: EARLIER },
        { ...pull, until: EARLIER },
      ]),
    ).toEqual([])
  })
})

describe('isFinished', () => {
  it('holds for an end that has come, and for a Google series made up to its end', () => {
    const done = { until: LATER, generatedThrough: LATER }
    expect(isFinished(source({ until: NOW }), NOW)).toBe(true)
    expect(isFinished(source({ ...done, importFrom: [] }), NOW)).toBe(true)
    expect(isFinished(source(done), NOW)).toBe(false)
    expect(isFinished(source({ ...done, generatedThrough: NOW, importFrom: [] }), NOW)).toBe(false)
    expect(isFinished(source({ ...done, generatedThrough: null, importFrom: [] }), NOW)).toBe(false)
    expect(isFinished(source({ importFrom: [] }), NOW)).toBe(false)
  })
})

describe('planSeriesMerge: what joins and what is kept aside', () => {
  it('plans the rule from the joined series, held to the strictest of them all', () => {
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
    const { target, baseId, aside } = planSeriesMerge([monthly, open], 'Gym', { at: NOW })
    expect([...aside]).toEqual([LEGS])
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
    const { target, days, slots, aside } = planSeriesMerge([yearly, monthly], 'Bills', { at: NOW })
    expect(target).toMatchObject({
      title: 'Bills',
      freq: 'monthly',
      weekdays: null,
      dayOfMonth: 4,
      startMinutes: 7 * 60,
      dayVariants: [],
      slots: [],
    })
    expect([days, slots, [...aside]]).toEqual([[], [], [PULL]])
  })

  it('goes by what the merge kept aside when told, whatever it would do now', () => {
    const told = (aside: string[]): readonly number[] | null =>
      planSeriesMerge([push, pull], 'Gym', { at: NOW, aside: new Set(aside) }).target.weekdays
    expect(told([PUSH])).toEqual([WEDNESDAY])
    expect(told([])).toEqual([MONDAY, WEDNESDAY])
  })

  it('ends with the last one that ends, and never when one has no end', () => {
    const sooner = { ...push, until: new Date(LATER.getTime() - 1) }
    const ending = { ...pull, until: LATER }
    const endOf = (sources: MergeSourceRow[], lastPlanned: Date | null = null): Date | null =>
      planSeriesMerge(sources, 'Gym', { at: NOW, lastPlanned }).target.until
    expect(endOf([sooner, ending])).toEqual(LATER)
    expect(endOf([push, ending])).toBeNull()
    expect(endOf([push, ending], LATER)).toBeNull()
  })

  it('does not end before a session that is already planned', () => {
    const planned = new Date(LATER.getTime() + 1)
    const plan = planSeriesMerge(
      [
        { ...push, until: LATER },
        { ...pull, until: LATER },
      ],
      'Gym',
      {
        at: NOW,
        lastPlanned: planned,
      },
    )
    expect(plan.target.until).toEqual(planned)
  })
})

describe('planSeriesMerge', () => {
  it('makes one weekly series whose days keep each source’s own time and title', () => {
    const { target, days } = planSeriesMerge([pull, push], 'Gym', { at: NOW })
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

    const { target, days } = planSeriesMerge([late, early], 'Gym', { at: NOW })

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
    const { target, days } = planSeriesMerge([varied, other], 'Gym - push', { at: NOW })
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
    const { target } = planSeriesMerge([tracked, fixed], 'Gym', { at: NOW })
    expect(target).toEqual(expect.objectContaining({ tracked: true, weeklyTarget: 3, fixed: true }))
    const both = planSeriesMerge([source({ usesGear: true }), pull], 'Gym', { at: NOW }).target
    expect(both).toEqual(expect.objectContaining({ weeklyTarget: null, usesGear: true }))
  })

  it('caps the summed weekly target at the largest one allowed', () => {
    const many = source({ weeklyTarget: 50 })
    expect(planSeriesMerge([many, pull], 'Gym', { at: NOW }).target.weeklyTarget).toBe(50)
  })

  it('puts a series that runs every day on all seven weekdays, first in week order', () => {
    const daily = source({ id: LEGS, title: 'Legs', freq: 'daily', weekdays: null })
    const plan = planSeriesMerge([pull, daily], 'Gym', { at: NOW })
    expect(plan.baseId).toBe(LEGS)
    expect(plan.target.freq).toBe('weekly')
    expect(plan.target.weekdays).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('reads a weekly series with no weekday list as having no days', () => {
    const bare = source({ id: LEGS, title: 'Legs', weekdays: null })
    expect(
      planSeriesMerge([push, bare], 'Gym', { at: NOW }).days.map((day) => day.sourceId),
    ).toEqual([PUSH])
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
    const { target, days, slots, baseOwners, baseId } = planSeriesMerge([legs, push], 'Gym', {
      at: NOW,
    })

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
    const { target } = planSeriesMerge([legs, push], 'Gym', { at: NOW })
    expect(seriesSlotsSchema.safeParse(target.slots).success).toBe(true)
    expect(dayVariantsSchema.safeParse(target.dayVariants).success).toBe(true)
  })

  it('numbers the same whatever order the series come in, from the number given', () => {
    const swim = source({ id: PULL, title: 'Swim', startMinutes: 15 * 60 })
    const plan = planSeriesMerge([swim, legs, push], 'Gym', { at: NOW, firstSlot: 4 })
    expect(planSeriesMerge([push, legs, swim], 'Gym', { at: NOW, firstSlot: 4 })).toEqual(plan)
    expect(plan.target.slots.map(({ slot, title }) => [slot, title])).toEqual([
      [4, 'Legs'],
      [5, 'Swim'],
    ])
  })

  it('takes the lower id first when two start on the same day and minute', () => {
    const later = source({ id: PULL, dayVariants: [{ weekday: MONDAY, startMinutes: NOON }] })
    expect(planSeriesMerge([later, push], 'Gym', { at: NOW }).baseId).toBe(PUSH)
    expect(planSeriesMerge([push, later], 'Gym', { at: NOW }).baseId).toBe(PUSH)
  })

  it('leaves the weekdays off an extra time that runs every day of the week it makes', () => {
    const { target } = planSeriesMerge([push, source({ id: LEGS, startMinutes: NOON })], 'Gym', {
      at: NOW,
    })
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
    const { target, slots } = planSeriesMerge([push, twice], 'Gym', { at: NOW })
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
    expect(planSeriesMerge([tracked, twice], 'Gym', { at: NOW }).target.weeklyTarget).toBe(6)
  })

  it('says which time of the merged series an event of a source is for', () => {
    const { slots } = planSeriesMerge([legs, push], 'Gym', { at: NOW, firstSlot: 3 })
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
      { at: NOW },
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
      { at: NOW },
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
  const { target } = planSeriesMerge([push, pull], 'Gym', { at: NOW })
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
