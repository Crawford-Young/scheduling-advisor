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
 * A series' variants: at most one per weekday, in weekday order (Sunday
 * first), so one stored list has one spelling and a lookup by weekday is
 * unambiguous.
 */
export const dayVariantsSchema = z
  .array(dayVariantSchema)
  .max(MAX_DAY_VARIANTS)
  .superRefine((variants, ctx) => {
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
  })
export type DayVariants = z.infer<typeof dayVariantsSchema>
