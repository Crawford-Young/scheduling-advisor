// In-app session reminders (cybond-specs#5, phase A): when an event's reminder
// is due. Pure and client-safe; the server's due read applies it after SQL.
import { z } from 'zod'
import { REMIND_MINUTES_OPTIONS } from '@/lib/schemas/reminders'

/** The longest lead time on offer: the due read looks no further ahead. */
export const MAX_REMIND_MINUTES_BEFORE = Math.max(...REMIND_MINUTES_OPTIONS)

const MS_PER_MINUTE = 60_000
const PENDING = 'pending'

/** The event columns the due check reads. */
export interface ReminderCandidate {
  readonly id: string
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly status: string
  readonly remindMinutesBefore: number | null
}

/** One reminder as the browser gets it; times are ISO strings. */
export interface DueReminder {
  readonly id: string
  readonly title: string
  readonly startAt: string
  readonly endAt: string
}

/** What the browser accepts as an answer of the due read (`/api/reminders/due`). */
export const dueRemindersSchema: z.ZodType<readonly DueReminder[]> = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    startAt: z.iso.datetime(),
    endAt: z.iso.datetime(),
  }),
)

/**
 * Whether `row`'s reminder shows at `now`: a pending, timed event (not all-day,
 * with a start and an end) with a lead time set, whose window has opened
 * (`now >= startAt - lead`) and which has not ended (`now < endAt`).
 */
export function isReminderDue(row: ReminderCandidate, now: Date): boolean {
  if (row.status !== PENDING || row.allDay) return false
  if (row.startAt === null || row.endAt === null || row.remindMinutesBefore === null) return false
  const opensAt = row.startAt.getTime() - row.remindMinutesBefore * MS_PER_MINUTE
  return now.getTime() >= opensAt && now.getTime() < row.endAt.getTime()
}

/** The browser's shape, built field by field; null for a row with no time. */
export function toDueReminder(row: ReminderCandidate): DueReminder | null {
  if (row.startAt === null || row.endAt === null) return null
  return {
    id: row.id,
    title: row.title,
    startAt: row.startAt.toISOString(),
    endAt: row.endAt.toISOString(),
  }
}
