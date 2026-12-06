import { z } from 'zod'

// Reminder lead times (cybond-specs#5), in minutes before the event starts.
// Client-safe: the event form's "Remind me" select reads these too.
export const REMIND_AT_START = 0
export const REMIND_10_MIN_BEFORE = 10
export const REMIND_30_MIN_BEFORE = 30
export const REMIND_60_MIN_BEFORE = 60

export const REMIND_MINUTES_OPTIONS = [
  REMIND_AT_START,
  REMIND_10_MIN_BEFORE,
  REMIND_30_MIN_BEFORE,
  REMIND_60_MIN_BEFORE,
] as const

export type RemindMinutesBefore = (typeof REMIND_MINUTES_OPTIONS)[number]

/** One of the offered lead times, or null for "no reminder". */
export const remindMinutesBeforeSchema = z.literal(REMIND_MINUTES_OPTIONS).nullable()

/**
 * The reminder field shared by events and series. On a series it is a FILL
 * field like `tracked`: stamped onto each generated occurrence. Like `fixed`,
 * a changed lead time also reaches the series' future pending occurrences.
 */
export const reminderShape = {
  remindMinutesBefore: remindMinutesBeforeSchema.optional(),
}
