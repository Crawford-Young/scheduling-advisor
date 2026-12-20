import { z } from 'zod'

/** Four digits of the year lead every instant `z.iso.datetime()` takes. */
const YEAR_DIGITS = 4
/** The first year an instant may hold: Postgres has no year 0. Four digits cap the last. */
const MIN_INSTANT_YEAR = 1

/** The refusal an instant or date in a year Postgres cannot store gets. */
export const STORABLE_YEAR_MESSAGE = 'The year must be 0001 or later'

/** Whether Postgres can store the instant's year (it has no year 0). */
export function hasStorableYear(instant: string): boolean {
  return Number(instant.slice(0, YEAR_DIGITS)) >= MIN_INSTANT_YEAR
}

/** `hasStorableYear` for a parsed date: `z.coerce.date()` also takes year 0 and negative years. */
export function isStorableDate(date: Date): boolean {
  return date.getUTCFullYear() >= MIN_INSTANT_YEAR
}

/**
 * An ISO instant a `timestamptz` column can hold. `z.iso.datetime()` alone takes
 * year 0000, which would fail the write instead of answering an input refusal.
 * `abort` keeps a non-instant to its one "Invalid ISO datetime" issue.
 */
export const instantSchema = z.iso
  .datetime({ abort: true })
  .refine(hasStorableYear, { message: STORABLE_YEAR_MESSAGE })

/** A date parsed from text or a number that a `timestamptz` column can hold. */
export const storableDateSchema = z.coerce
  .date()
  .refine(isStorableDate, { message: STORABLE_YEAR_MESSAGE })
