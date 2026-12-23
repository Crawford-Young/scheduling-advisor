import { z } from 'zod'
import { detailBlocksSchema } from '@/lib/schemas/detail-blocks'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'

// Sunday-first weekday index, matching Postgres/JS `Date#getDay()` (0-6).
export const MIN_WEEKDAY = 0
export const MAX_WEEKDAY = 6

// Minutes-since-midnight, local wall-clock in the series' `timeZone`.
export const MIN_START_MINUTES = 0
export const MAX_START_MINUTES = 1439

/** One variant per weekday at most, so a list never outgrows the week. */
export const MAX_DAY_VARIANTS = MAX_WEEKDAY - MIN_WEEKDAY + 1

/**
 * One weekday's overrides on a series (cybond-specs#46). Only `weekday` is
 * required; a key that is absent means "use the series' own value". Strict, so
 * a mistyped key is refused rather than silently dropped.
 */
export const dayVariantSchema = z.strictObject({
  weekday: z.number().int().min(MIN_WEEKDAY).max(MAX_WEEKDAY),
  title: z.string().min(1, 'Title required').max(MAX_TITLE_LENGTH).optional(),
  description: z.string().nullable().optional(),
  startMinutes: z.number().int().min(MIN_START_MINUTES).max(MAX_START_MINUTES).optional(),
  durationMin: z.number().int().positive().optional(),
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

/** Refuses two variants of one weekday, and variants out of weekday order. */
function refineWeekdayOrder(variants: readonly DayVariant[], ctx: z.RefinementCtx): void {
  variants.forEach(({ weekday }, index) => {
    const previous = variants[index - 1]?.weekday
    if (previous === undefined) return
    if (weekday === previous) {
      ctx.addIssue({ code: 'custom', message: 'Each weekday takes one variant', path: [index] })
    } else if (weekday < previous) {
      ctx.addIssue({
        code: 'custom',
        message: 'Day variants go in weekday order, Sunday first',
        path: [index],
      })
    }
  })
}

/**
 * A series' variants: at most one per weekday, in weekday order (Sunday
 * first), so one stored list has one spelling and a lookup by weekday is
 * unambiguous.
 */
export const dayVariantsSchema = z
  .array(dayVariantSchema)
  .max(MAX_DAY_VARIANTS)
  .superRefine(refineWeekdayOrder)
/** The same list as an update sends it (`sentDayVariantSchema`). */
export const sentDayVariantsSchema = z
  .array(sentDayVariantSchema)
  .max(MAX_DAY_VARIANTS)
  .superRefine(refineWeekdayOrder)
export type DayVariants = z.infer<typeof dayVariantsSchema>
