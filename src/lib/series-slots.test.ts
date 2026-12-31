import { describe, expect, it } from 'vitest'
import {
  daySlots,
  distinctDays,
  nextSlotNumber,
  slotDays,
  ruleWeekdays,
  slotClash,
  slotRunsOn,
  slotsOnRuleDays,
  timesOnRuleDays,
  titleDropped,
  variantAt,
  type SlotRule,
} from '@/lib/series-slots'

const MONDAY = 1
const WEDNESDAY = 3
const NINE = 540
const NOON = 720
const SIX_PM = 1080

function rule(overrides: Partial<SlotRule> = {}): SlotRule {
  return {
    title: 'Walk',
    freq: 'weekly',
    weekdays: [MONDAY, WEDNESDAY],
    startMinutes: NINE,
    durationMin: 60,
    slots: [],
    dayVariants: [],
    ...overrides,
  }
}

describe('variantAt', () => {
  const variants = [
    { weekday: MONDAY, title: 'Base' },
    { weekday: MONDAY, slot: 2, title: 'Second' },
  ]

  it('finds the variant of a weekday at its slot, the series own when it names none', () => {
    expect(variantAt(variants, MONDAY, 0)?.title).toBe('Base')
    expect(variantAt(variants, MONDAY, 2)?.title).toBe('Second')
    expect(variantAt(variants, MONDAY, 1)).toBeUndefined()
    expect(variantAt(variants, WEDNESDAY, 0)).toBeUndefined()
  })
})

describe('ruleWeekdays', () => {
  it('lists a weekly rule days in week order, and every day of a daily one', () => {
    expect(ruleWeekdays({ freq: 'weekly', weekdays: [WEDNESDAY, MONDAY] })).toEqual([1, 3])
    expect(ruleWeekdays({ freq: 'weekly', weekdays: null })).toEqual([])
    expect(ruleWeekdays({ freq: 'daily', weekdays: null })).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('lists none for a monthly or yearly rule', () => {
    expect(ruleWeekdays({ freq: 'monthly', weekdays: null })).toEqual([])
    expect(ruleWeekdays({ freq: 'yearly', weekdays: null })).toEqual([])
  })
})

describe('daySlots', () => {
  it('is the series own time alone when it has no other', () => {
    expect(daySlots(rule(), MONDAY)).toEqual([
      { slot: 0, title: 'Walk', startMinutes: NINE, durationMin: 60 },
    ])
  })

  it('lists every slot that runs on the day in time order, each with its title', () => {
    const slots = [
      { slot: 1, startMinutes: SIX_PM, durationMin: 30, title: 'Evening' },
      { slot: 3, startMinutes: 420, durationMin: 20 },
      { slot: 4, startMinutes: NOON, durationMin: 20, weekdays: [WEDNESDAY] },
    ]
    expect(daySlots(rule({ slots }), MONDAY)).toEqual([
      { slot: 3, title: 'Walk', startMinutes: 420, durationMin: 20 },
      { slot: 0, title: 'Walk', startMinutes: NINE, durationMin: 60 },
      { slot: 1, title: 'Evening', startMinutes: SIX_PM, durationMin: 30 },
    ])
    expect(daySlots(rule({ slots }), WEDNESDAY).map(({ slot }) => slot)).toEqual([3, 0, 4, 1])
  })

  it('reads each slot through its own variant', () => {
    const slots = [{ slot: 1, startMinutes: SIX_PM, durationMin: 30, title: 'Evening' }]
    const dayVariants = [
      { weekday: MONDAY, startMinutes: NOON },
      { weekday: MONDAY, slot: 1, title: 'Late', durationMin: 45 },
    ]
    expect(daySlots(rule({ slots, dayVariants }), MONDAY)).toEqual([
      { slot: 0, title: 'Walk', startMinutes: NOON, durationMin: 60 },
      { slot: 1, title: 'Late', startMinutes: SIX_PM, durationMin: 45 },
    ])
  })
})

describe('slotRunsOn', () => {
  it('runs on every day unless it lists its own', () => {
    expect(slotRunsOn({}, MONDAY)).toBe(true)
    expect(slotRunsOn({ weekdays: [WEDNESDAY] }, MONDAY)).toBe(false)
    expect(slotRunsOn({ weekdays: [WEDNESDAY] }, WEDNESDAY)).toBe(true)
  })
})

describe('slotClash', () => {
  it('answers the first day two times start together', () => {
    const slots = [{ slot: 1, startMinutes: NINE, durationMin: 30, weekdays: [WEDNESDAY] }]
    expect(slotClash(rule({ slots }))).toEqual({ weekday: WEDNESDAY, startMinutes: NINE })
  })

  it('reads the variants, so a moved day can clash or stop clashing', () => {
    const slots = [{ slot: 1, startMinutes: SIX_PM, durationMin: 30 }]
    const moved = [{ weekday: MONDAY, startMinutes: SIX_PM }]
    expect(slotClash(rule({ slots }))).toBeNull()
    expect(slotClash(rule({ slots, dayVariants: moved }))).toEqual({
      weekday: MONDAY,
      startMinutes: SIX_PM,
    })
  })
})

describe('slotsOnRuleDays', () => {
  const slot = { slot: 1, startMinutes: NOON, durationMin: 30 }

  it('keeps a slot with no days of its own, and one whose days are all in the rule', () => {
    const own = { ...slot, slot: 2, weekdays: [MONDAY] }
    expect(slotsOnRuleDays([slot, own], [MONDAY, WEDNESDAY])).toEqual([slot, own])
  })

  it('drops the days the rule left, and a slot left with none', () => {
    const both = { ...slot, weekdays: [MONDAY, WEDNESDAY] }
    const gone = { ...slot, slot: 2, weekdays: [WEDNESDAY] }
    expect(slotsOnRuleDays([both, gone], [MONDAY])).toEqual([{ ...slot, weekdays: [MONDAY] }])
  })
})

describe('timesOnRuleDays', () => {
  const evening = { slot: 1, startMinutes: SIX_PM, durationMin: 30 }
  const held = {
    slots: [evening, { ...evening, slot: 2, weekdays: [WEDNESDAY] as [number] }],
    dayVariants: [
      { weekday: MONDAY, slot: 1, title: 'Late' },
      { weekday: MONDAY, slot: 2, title: 'Never runs' },
      { weekday: WEDNESDAY, title: 'Hills' },
    ],
  }

  it('drops the times and the day values of a day the rule leaves', () => {
    expect(timesOnRuleDays(held, [MONDAY])).toEqual({
      slots: [evening],
      dayVariants: [held.dayVariants[0]],
    })
  })

  it('keeps no time and no day value for a rule with no weekdays', () => {
    expect(timesOnRuleDays(held, [])).toEqual({ slots: [], dayVariants: [] })
  })

  it('takes a sent list of times whole, and drops the day values of a time not in it', () => {
    expect(timesOnRuleDays(held, [MONDAY, WEDNESDAY], [])).toEqual({
      slots: [],
      dayVariants: [held.dayVariants[2]],
    })
  })
})

describe('slotDays', () => {
  it('is the rule days the slot runs on', () => {
    const slots = [{ slot: 1, startMinutes: NOON, durationMin: 30, weekdays: [WEDNESDAY] }]
    expect(slotDays(rule({ slots }), 0)).toEqual([MONDAY, WEDNESDAY])
    expect(slotDays(rule({ slots }), 1)).toEqual([WEDNESDAY])
    expect(slotDays(rule({ slots }), 9)).toEqual([])
  })
})

describe('nextSlotNumber', () => {
  it('is one above every number given so far, from 1', () => {
    expect(nextSlotNumber([])).toBe(1)
    expect(nextSlotNumber([0])).toBe(1)
    expect(nextSlotNumber([1, 4, 2])).toBe(5)
  })
})

describe('titleDropped', () => {
  const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
  const evening = { slot: 1, startMinutes: SIX_PM, durationMin: 30, title: 'Evening' }
  const lunch = { slot: 2, startMinutes: NOON, durationMin: 30, title: 'Lunch' }
  const untitled = { slot: 1, startMinutes: SIX_PM, durationMin: 30 }

  it('is null for a time with no title of its own', () => {
    const series = rule({ slots: [lunch], dayVariants: [{ weekday: MONDAY, title: 'Legs' }] })
    expect(titleDropped(series, { weekday: WEDNESDAY, slot: 0 })).toBeNull()
    expect(titleDropped(series, { weekday: MONDAY, slot: 9 })).toBeNull()
  })

  it('takes a time’s title off that time alone, on every day', () => {
    const series = rule({ slots: [evening, lunch] })
    expect(titleDropped(series, { weekday: MONDAY, slot: 1 })).toEqual({
      weekdays: EVERY_DAY,
      slots: [untitled, lunch],
      dayVariants: [],
    })
  })

  it('takes a day’s title off each day of the series’ own time that has the same one', () => {
    const dayVariants = [
      { weekday: MONDAY, title: 'Legs', startMinutes: NOON },
      { weekday: MONDAY, slot: 2, title: 'Legs' },
      { weekday: WEDNESDAY, title: 'Legs' },
      { weekday: 5, title: 'Arms' },
    ]
    const series = rule({ weekdays: [MONDAY, WEDNESDAY, 5], slots: [lunch], dayVariants })
    expect(titleDropped(series, { weekday: MONDAY, slot: 0 })).toEqual({
      weekdays: [MONDAY, WEDNESDAY],
      slots: [lunch],
      dayVariants: [
        { weekday: MONDAY, startMinutes: NOON },
        { weekday: MONDAY, slot: 2, title: 'Legs' },
        { weekday: 5, title: 'Arms' },
      ],
    })
  })

  it('leaves the time’s title on its other days when the edited day had another', () => {
    const slot = { ...evening, weekdays: [MONDAY, WEDNESDAY] as [number, ...number[]] }
    const series = rule({
      freq: 'daily',
      weekdays: null,
      slots: [slot],
      dayVariants: [{ weekday: MONDAY, slot: 1, title: 'Late' }],
    })
    expect(titleDropped(series, { weekday: MONDAY, slot: 1 })).toEqual({
      weekdays: [MONDAY],
      slots: [{ ...untitled, weekdays: [MONDAY, WEDNESDAY] }],
      dayVariants: [{ weekday: WEDNESDAY, slot: 1, title: 'Evening' }],
    })
  })
})

describe('distinctDays', () => {
  const rule: SlotRule = {
    freq: 'weekly',
    weekdays: [MONDAY, WEDNESDAY],
    title: 'Swim',
    startMinutes: NINE,
    durationMin: 30,
    slots: [],
    dayVariants: [],
  }

  it('says nothing when every day has the title and times of the series', () => {
    expect(distinctDays(rule)).toEqual([])
    expect(
      distinctDays({ ...rule, slots: [{ slot: 1, startMinutes: SIX_PM, durationMin: 45 }] }),
    ).toEqual([])
    // A variant that restates the series' own values changes no line.
    expect(
      distinctDays({
        ...rule,
        dayVariants: [{ weekday: MONDAY, title: 'Swim', startMinutes: NINE }],
      }),
    ).toEqual([])
  })

  it.each([
    ['title', { title: 'Drills' }],
    ['start', { startMinutes: NOON }],
    ['length', { durationMin: 45 }],
  ])('lists every day once one has its own %s, Sunday first', (_, own) => {
    const days = distinctDays({ ...rule, dayVariants: [{ weekday: WEDNESDAY, ...own }] })

    expect(days).toEqual([
      { weekday: MONDAY, slot: 0, title: 'Swim', startMinutes: NINE, durationMin: 30 },
      { weekday: WEDNESDAY, slot: 0, title: 'Swim', startMinutes: NINE, durationMin: 30, ...own },
    ])
  })

  it('lists both times of a day, in time order, when an extra time has its own title', () => {
    const days = distinctDays({
      ...rule,
      slots: [
        { slot: 1, startMinutes: SIX_PM, durationMin: 45, title: 'Drills', weekdays: [MONDAY] },
      ],
    })

    expect(days.map(({ weekday, title }) => [weekday, title])).toEqual([
      [MONDAY, 'Swim'],
      [MONDAY, 'Drills'],
      [WEDNESDAY, 'Swim'],
    ])
  })

  it('covers all seven days of a daily rule', () => {
    const days = distinctDays({
      ...rule,
      freq: 'daily',
      weekdays: null,
      dayVariants: [{ weekday: MONDAY, title: 'Drills' }],
    })

    expect(days.map((day) => day.weekday)).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it.each(['monthly', 'yearly'] as const)('has no days for a %s rule', (freq) => {
    expect(distinctDays({ ...rule, freq, weekdays: null })).toEqual([])
  })
})
