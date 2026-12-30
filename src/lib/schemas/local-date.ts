// The local dates and the named zone a caller asks with. Pure module: the MCP
// read core and the `/api/v1` contract share it.
import { z } from 'zod'
import { resolveTimeZone } from '@/lib/viewer-time-zone'

/** The years a date may fall in: wide for a calendar, and far inside what `Date` can hold. */
export const MIN_DATE_YEAR = 2000
export const MAX_DATE_YEAR = 2100

const YEAR_DIGITS = 4

// A zone is any name Intl accepts (`resolveTimeZone`; the `tz` cookie also
// refuses a raw offset), read in any letter case and answered in the spelling
// Intl resolves, so the raw input is never echoed.
export const namedZoneSchema = z
  .string()
  .trim()
  .transform((zone, context) => {
    const resolved = resolveTimeZone(zone)
    if (resolved !== null) return resolved
    context.issues.push({ code: 'custom', message: 'Unknown time zone', input: zone })
    return z.NEVER
  })

// `z.iso.date()` is strict `YYYY-MM-DD` and refuses impossible dates (Feb 30).
// The year bound keeps every date, and the day after it, an instant `Date`
// can hold: year 9999 plus a day is not one.
export const localDateSchema = z.iso.date().refine((date) => {
  const year = Number(date.slice(0, YEAR_DIGITS))
  return year >= MIN_DATE_YEAR && year <= MAX_DATE_YEAR
}, `The year must be from ${MIN_DATE_YEAR} to ${MAX_DATE_YEAR}`)
