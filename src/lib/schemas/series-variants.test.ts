import { describe, expect, it } from 'vitest'
import {
  MAX_DAY_VARIANTS,
  MAX_SERIES_SLOTS,
  MAX_SLOT_NUMBER,
  dayVariantSchema,
  dayVariantsSchema,
  seriesSlotSchema,
  seriesSlotsSchema,
  type DayVariant,
} from '@/lib/schemas/series-variants'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'

// cybond-specs#46: a series' per-weekday variants. Each entry names one
// weekday and only the fields that differ from the series on that day; a key
// that is absent means "the series' own value".

const NOTE = { kind: 'note', id: 'n1', text: 'Legs today', shared: false } as const
const LAST_MINUTE_OF_DAY = 1439
const DAYS_PER_WEEK = 7

describe('dayVariantSchema', () => {
  it('accepts a weekday alone: every field falls back to the series', () => {
    expect(dayVariantSchema.parse({ weekday: 1 })).toEqual({ weekday: 1 })
  })

  it('accepts every override field together', () => {
    const variant = {
      weekday: 6,
      title: 'Long run',
      description: null,
      startMinutes: 480,
      durationMin: 90,
      details: [NOTE],
    }
    expect(dayVariantSchema.parse(variant)).toEqual(variant)
  })

  it.each([0, 6])('accepts weekday %i, the ends of the Sunday-first week', (weekday) => {
    expect(dayVariantSchema.safeParse({ weekday }).success).toBe(true)
  })

  it.each([-1, 7, 1.5])('rejects weekday %s', (weekday) => {
    expect(dayVariantSchema.safeParse({ weekday }).success).toBe(false)
  })

  it('requires a weekday', () => {
    expect(dayVariantSchema.safeParse({ title: 'Legs' }).success).toBe(false)
  })

  it('takes a slot from 1 up: slot 0 is spelled by leaving it out', () => {
    expect(dayVariantSchema.parse({ weekday: 1, slot: 1 })).toEqual({ weekday: 1, slot: 1 })
    expect(dayVariantSchema.safeParse({ weekday: 1, slot: MAX_SLOT_NUMBER }).success).toBe(true)
  })

  it.each([0, -1, 1.5, MAX_SLOT_NUMBER + 1, '1', null])('rejects slot %s', (slot) => {
    expect(dayVariantSchema.safeParse({ weekday: 1, slot }).success).toBe(false)
  })

  it('rejects an unknown key rather than dropping it', () => {
    expect(dayVariantSchema.safeParse({ weekday: 1, color: 'blue' }).success).toBe(false)
  })

  it('rejects an empty title and one over the event title cap', () => {
    expect(dayVariantSchema.safeParse({ weekday: 1, title: '' }).success).toBe(false)
    const longest = 'a'.repeat(MAX_TITLE_LENGTH)
    expect(dayVariantSchema.safeParse({ weekday: 1, title: longest }).success).toBe(true)
    expect(dayVariantSchema.safeParse({ weekday: 1, title: `${longest}a` }).success).toBe(false)
  })

  it('bounds startMinutes to one day, like the series rule', () => {
    expect(dayVariantSchema.safeParse({ weekday: 1, startMinutes: 0 }).success).toBe(true)
    expect(
      dayVariantSchema.safeParse({ weekday: 1, startMinutes: LAST_MINUTE_OF_DAY }).success,
    ).toBe(true)
    expect(
      dayVariantSchema.safeParse({ weekday: 1, startMinutes: LAST_MINUTE_OF_DAY + 1 }).success,
    ).toBe(false)
    expect(dayVariantSchema.safeParse({ weekday: 1, startMinutes: -1 }).success).toBe(false)
  })

  it('takes only a positive whole durationMin', () => {
    expect(dayVariantSchema.safeParse({ weekday: 1, durationMin: 1 }).success).toBe(true)
    expect(dayVariantSchema.safeParse({ weekday: 1, durationMin: 0 }).success).toBe(false)
    expect(dayVariantSchema.safeParse({ weekday: 1, durationMin: 1.5 }).success).toBe(false)
  })

  it('validates details as a detail block list', () => {
    expect(
      dayVariantSchema.safeParse({ weekday: 1, details: [{ kind: 'video', id: 'v' }] }).success,
    ).toBe(false)
  })
})

describe('dayVariantsSchema', () => {
  it('accepts an empty list: a series with no variants', () => {
    expect(dayVariantsSchema.parse([])).toEqual([])
  })

  it('accepts one variant per weekday, Sunday first', () => {
    const week: DayVariant[] = Array.from({ length: DAYS_PER_WEEK }, (_, weekday) => ({
      weekday,
    }))
    expect(dayVariantsSchema.parse(week)).toEqual(week)
  })

  it('rejects a weekday that comes round again after Saturday', () => {
    const pastSaturday = Array.from({ length: DAYS_PER_WEEK + 1 }, (_, index) => ({
      weekday: index % DAYS_PER_WEEK,
    }))
    const result = dayVariantsSchema.safeParse(pastSaturday)
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'Day variants go in weekday order, Sunday first',
    ])
  })

  it('caps the list, even one in valid order', () => {
    const saturdaySlots: DayVariant[] = Array.from(
      { length: MAX_DAY_VARIANTS + 1 },
      (_, index) => ({
        weekday: 6,
        slot: index + 1,
      }),
    )
    const atCap = saturdaySlots.slice(0, MAX_DAY_VARIANTS)
    expect(dayVariantsSchema.safeParse(atCap).success).toBe(true)
    const result = dayVariantsSchema.safeParse(saturdaySlots)
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', maximum: MAX_DAY_VARIANTS }),
    ])
  })

  it('rejects two variants for one weekday', () => {
    const result = dayVariantsSchema.safeParse([{ weekday: 2 }, { weekday: 2, title: 'Legs' }])
    expect(result.success).toBe(false)
    expect(result.error?.issues.map((issue) => issue.message)).toContain(
      'Each weekday takes one variant',
    )
  })

  it('accepts one variant per weekday and slot, a weekday in slot order', () => {
    const variants: DayVariant[] = [
      { weekday: 1, title: 'Legs' },
      { weekday: 1, slot: 1, title: 'Stretch' },
      { weekday: 1, slot: 3 },
      { weekday: 2, slot: 1 },
    ]
    expect(dayVariantsSchema.parse(variants)).toEqual(variants)
  })

  it('rejects two variants for one weekday and slot', () => {
    const result = dayVariantsSchema.safeParse([
      { weekday: 2, slot: 1 },
      { weekday: 2, slot: 1, title: 'Legs' },
    ])
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ message: 'Each weekday takes one variant per slot', path: [1] }),
    ])
  })

  it.each([
    ['slot 0 after slot 1', [{ weekday: 2, slot: 1 }, { weekday: 2 }]],
    [
      'a lower slot after a higher one',
      [
        { weekday: 2, slot: 3 },
        { weekday: 2, slot: 1 },
      ],
    ],
  ])("rejects a weekday's variants out of slot order: %s", (_, variants) => {
    expect(dayVariantsSchema.safeParse(variants).error?.issues).toEqual([
      expect.objectContaining({
        message: "A weekday's variants go in slot order",
        path: [1],
      }),
    ])
  })

  it('rejects variants out of weekday order', () => {
    const result = dayVariantsSchema.safeParse([{ weekday: 3 }, { weekday: 1 }])
    expect(result.success).toBe(false)
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'Day variants go in weekday order, Sunday first',
    ])
  })

  it('rejects a list holding an invalid variant', () => {
    expect(dayVariantsSchema.safeParse([{ weekday: 1, title: '' }]).success).toBe(false)
  })

  it('rejects a value that is not a list', () => {
    expect(dayVariantsSchema.safeParse({ weekday: 1 }).success).toBe(false)
  })
})

// cybond-specs#46: a series' extra time slots. Its own start and length are
// slot 0, never listed here.
const EVENING = { slot: 1, startMinutes: 1200, durationMin: 30 } as const

describe('seriesSlotSchema', () => {
  it('accepts a number, a start and a length: the title and days are the series own', () => {
    expect(seriesSlotSchema.parse(EVENING)).toEqual(EVENING)
  })

  it('accepts its own title and weekdays', () => {
    const slot = { ...EVENING, title: 'Evening stretch', weekdays: [0, 1, 6] }
    expect(seriesSlotSchema.parse(slot)).toEqual(slot)
  })

  it.each(['slot', 'startMinutes', 'durationMin'] as const)('requires %s', (key) => {
    const partial = Object.fromEntries(Object.entries(EVENING).filter(([name]) => name !== key))
    expect(seriesSlotSchema.safeParse(partial).success).toBe(false)
  })

  it.each([0, -1, 1.5, MAX_SLOT_NUMBER + 1])('rejects slot %s', (slot) => {
    expect(seriesSlotSchema.safeParse({ ...EVENING, slot }).success).toBe(false)
  })

  it.each([
    ['startMinutes', -1],
    ['startMinutes', LAST_MINUTE_OF_DAY + 1],
    ['durationMin', 0],
    ['durationMin', 1.5],
    ['title', ''],
    ['title', 'a'.repeat(MAX_TITLE_LENGTH + 1)],
    ['weekdays', []],
    ['weekdays', [7]],
    ['weekdays', [1, 1]],
    ['weekdays', [3, 1]],
  ])('rejects %s %j', (key, value) => {
    expect(seriesSlotSchema.safeParse({ ...EVENING, [key]: value }).success).toBe(false)
  })

  it('rejects an unknown key rather than dropping it', () => {
    expect(seriesSlotSchema.safeParse({ ...EVENING, color: 'blue' }).success).toBe(false)
  })
})

describe('seriesSlotsSchema', () => {
  it('accepts an empty list: a series with one time a day', () => {
    expect(seriesSlotsSchema.parse([])).toEqual([])
  })

  it('accepts slots in number order, gaps included: a removed number stays free', () => {
    const slots = [EVENING, { ...EVENING, slot: 4, startMinutes: 720 }]
    expect(seriesSlotsSchema.parse(slots)).toEqual(slots)
  })

  it.each([
    ['one number twice', 1, 'Each slot number is used once'],
    ['a lower number after a higher one', 0, 'Slots go in number order'],
  ])('rejects %s', (_, step, message) => {
    const slots = [
      { ...EVENING, slot: 2 },
      { ...EVENING, slot: 1 + step, startMinutes: 720 },
    ]
    expect(seriesSlotsSchema.safeParse(slots).error?.issues).toEqual([
      expect.objectContaining({ message, path: [1] }),
    ])
  })

  it('takes slots up to the cap and refuses one past it', () => {
    const slots = Array.from({ length: MAX_SERIES_SLOTS + 1 }, (_, i) => ({
      ...EVENING,
      slot: i + 1,
      startMinutes: i,
    }))
    expect(seriesSlotsSchema.safeParse(slots.slice(0, MAX_SERIES_SLOTS)).success).toBe(true)
    expect(seriesSlotsSchema.safeParse(slots).success).toBe(false)
  })

  it('leaves room for a variant on every weekday of every slot', () => {
    const variants = Array.from({ length: DAYS_PER_WEEK }, (_, weekday) => [
      { weekday },
      ...Array.from({ length: MAX_SERIES_SLOTS }, (__, i) => ({ weekday, slot: i + 1 })),
    ]).flat()
    expect(variants).toHaveLength(MAX_DAY_VARIANTS)
    expect(dayVariantsSchema.safeParse(variants).success).toBe(true)
  })

  it('rejects a value that is not a list', () => {
    expect(seriesSlotsSchema.safeParse(EVENING).success).toBe(false)
  })
})
