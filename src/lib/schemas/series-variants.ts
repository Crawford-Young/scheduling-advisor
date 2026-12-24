import { z } from 'zod'
import { detailBlocksSchema } from '@/lib/schemas/detail-blocks'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'

// Sunday-first weekday index, matching Postgres/JS `Date#getDay()` (0-6).
export const MIN_WEEKDAY = 0
export const MAX_WEEKDAY = 6

// Minutes-since-midnight, local wall-clock in the series' `timeZone`.
export const MIN_START_MINUTES = 0
export const MAX_START_MINUTES = 1439

/**
 * A series' own start and length: the slot an occurrence or a variant is in
 * when it names none. Extra slots count from 1.
 */
export const BASE_SLOT = 0
const MIN_SLOT_NUMBER = BASE_SLOT + 1
/** `events.series_slot` is a smallint. */
export const MAX_SLOT_NUMBER = 32767
/** Extra slots a series may hold beside its own. */
export const MAX_SERIES_SLOTS = 12

const DAYS_PER_WEEK = MAX_WEEKDAY - MIN_WEEKDAY + 1
/** One variant per weekday and slot at most. */
export const MAX_DAY_VARIANTS = DAYS_PER_WEEK * (MAX_SERIES_SLOTS + 1)

const slotSchema = z.number().int().min(MIN_SLOT_NUMBER).max(MAX_SLOT_NUMBER)
export const weekdaySchema = z.number().int().min(MIN_WEEKDAY).max(MAX_WEEKDAY)
const titleSchema = z.string().min(1, 'Title required').max(MAX_TITLE_LENGTH)
const startMinutesSchema = z.number().int().min(MIN_START_MINUTES).max(MAX_START_MINUTES)
const durationMinSchema = z.number().int().positive()

/**
 * One weekday's overrides on a series (cybond-specs#46). Only `weekday` is
 * required; a key that is absent means "use the series' own value", and an
 * absent `slot` means the series' own slot (`BASE_SLOT`, never written out, so
 * a variant has one spelling). Strict, so a mistyped key is refused rather than
 * silently dropped.
 */
export const dayVariantSchema = z.strictObject({
  weekday: weekdaySchema,
  slot: slotSchema.optional(),
  title: titleSchema.optional(),
  description: z.string().nullable().optional(),
  startMinutes: startMinutesSchema.optional(),
  durationMin: durationMinSchema.optional(),
  details: detailBlocksSchema.optional(),
})
export type DayVariant = z.infer<typeof dayVariantSchema>

/**
 * A weekday as an update of the series sends it. `keepDetails` leaves that
 * weekday's stored details as they are, whatever `details` says: a page opened
 * earlier holds old ones, and a check-in may have moved the plan in them since.
 * Without it an absent `details` clears them. Never stored.
 */
export const sentDayVariantSchema = dayVariantSchema.extend({
  keepDetails: z.literal(true).optional(),
})
export type SentDayVariant = z.infer<typeof sentDayVariantSchema>

/** Refuses two variants of one weekday and slot, and variants out of order. */
function refineVariantOrder(variants: readonly DayVariant[], ctx: z.RefinementCtx): void {
  variants.forEach(({ weekday, slot = BASE_SLOT }, index) => {
    const previous = variants[index - 1]
    if (previous === undefined) return
    const previousSlot = previous.slot ?? BASE_SLOT
    const reject = (message: string): void => {
      ctx.addIssue({ code: 'custom', message, path: [index] })
    }
    if (weekday < previous.weekday) {
      reject('Day variants go in weekday order, Sunday first')
    } else if (weekday > previous.weekday) {
      return
    } else if (slot < previousSlot) {
      reject("A weekday's variants go in slot order")
    } else if (slot === previousSlot) {
      reject(
        slot === BASE_SLOT
          ? 'Each weekday takes one variant'
          : 'Each weekday takes one variant per slot',
      )
    }
  })
}

/**
 * A series' variants: at most one per weekday and slot, in weekday order
 * (Sunday first) and slot order within a weekday, so one stored list has one
 * spelling and a lookup by weekday and slot is unambiguous.
 */
export const dayVariantsSchema = z
  .array(dayVariantSchema)
  .max(MAX_DAY_VARIANTS)
  .superRefine(refineVariantOrder)
/** The same list as an update sends it (`sentDayVariantSchema`). */
export const sentDayVariantsSchema = z
  .array(sentDayVariantSchema)
  .max(MAX_DAY_VARIANTS)
  .superRefine(refineVariantOrder)
export type DayVariants = z.infer<typeof dayVariantsSchema>

/** Whether each number is above the one before it. */
function ascends(values: readonly number[]): boolean {
  return values.every((value, index) => index === 0 || value > values[index - 1]!)
}

/**
 * One extra time a day on a series (cybond-specs#46). `slot` is the number its
 * occurrences carry (`events.series_slot`): never reused on the series once
 * given, even after its slot is removed, because occurrences kept from the old
 * slot still carry it. An absent title or weekday list is the series' own.
 */
export const seriesSlotSchema = z.strictObject({
  slot: slotSchema,
  startMinutes: startMinutesSchema,
  durationMin: durationMinSchema,
  title: titleSchema.optional(),
  weekdays: z
    .array(weekdaySchema)
    .nonempty()
    .refine(ascends, 'Weekdays go in order, Sunday first, each once')
    .optional(),
})
export type SeriesSlot = z.infer<typeof seriesSlotSchema>

/** A series' extra slots, in number order, each number once; gaps are removed slots. */
export const seriesSlotsSchema = z
  .array(seriesSlotSchema)
  .max(MAX_SERIES_SLOTS)
  .superRefine((slots, ctx) => {
    slots.forEach(({ slot }, index) => {
      const previous = slots[index - 1]?.slot
      if (previous === undefined || slot > previous) return
      ctx.addIssue({
        code: 'custom',
        message: slot === previous ? 'Each slot number is used once' : 'Slots go in number order',
        path: [index],
      })
    })
  })
