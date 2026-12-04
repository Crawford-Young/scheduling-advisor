import { z } from 'zod'

/**
 * One LOCAL calendar day as two real instants, half-open `[dayStart, dayEnd)`
 * (cybond-specs#9). Only the browser knows the viewer's zone, so it computes the
 * range and the server filters on the instants it is sent, never on a day of
 * its own (the server's local day is UTC in production).
 */
export interface DayRange {
  /** ISO instant of the day's local midnight. */
  readonly dayStart: string
  /** ISO instant of the NEXT day's local midnight (exclusive). */
  readonly dayEnd: string
}

const HOURS_PER_MAX_RANGE = 36
const MS_PER_HOUR = 60 * 60 * 1000
/** A local day is 23 to 25 hours; anything past this is not a day. */
export const MAX_DAY_RANGE_MS = HOURS_PER_MAX_RANGE * MS_PER_HOUR

/**
 * The local day `YYYY-MM-DD` as a range. Built from local `Date` fields
 * (local-wall-clock invariant): the next day's midnight comes from the date
 * fields, never `+ 24 h`, so a daylight-saving day is 23 or 25 hours.
 */
export function localDayRange(date: string): DayRange {
  const [year, month, day] = date.split('-').map(Number)
  return {
    dayStart: new Date(year!, month! - 1, day!).toISOString(),
    dayEnd: new Date(year!, month! - 1, day! + 1).toISOString(),
  }
}

/** Server-side validation of a sent range: ISO instants, end after start, at most 36 h. */
export const dayRangeSchema = z
  .strictObject({
    dayStart: z.iso.datetime(),
    dayEnd: z.iso.datetime(),
  })
  .refine(
    ({ dayStart, dayEnd }) => {
      const span = Date.parse(dayEnd) - Date.parse(dayStart)
      return span > 0 && span <= MAX_DAY_RANGE_MS
    },
    { message: 'Invalid day range' },
  )
