import { z } from 'zod'

// A habit's weekly session target. Fifty covers several sessions a day, every
// day; anything above it is a typo, not a plan.
export const MIN_WEEKLY_TARGET = 1
export const MAX_WEEKLY_TARGET = 50

export const weeklyTargetSchema = z.number().int().min(MIN_WEEKLY_TARGET).max(MAX_WEEKLY_TARGET)

/**
 * Habit tracking fields shared by events and series. On a series they are FILL
 * fields: stamped onto each occurrence at generation time, never retro-edited
 * onto existing rows.
 */
export const trackingShape = {
  tracked: z.boolean().optional(),
  weeklyTarget: weeklyTargetSchema.nullable().optional(),
}
