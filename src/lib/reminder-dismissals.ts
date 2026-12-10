// Per-device reminder dismissals (cybond-specs#5, phase A). Keyed by event id
// AND start, so a moved event reminds again. Nothing is written to the server:
// `events.reminder_sent_at` is reserved for push delivery.

/** One localStorage entry: a map of dismissal key to the event's start (ms). */
export const REMINDER_DISMISSALS_KEY = 'cybond:reminder-dismissals'

/** Dismissals of events that started longer ago than this are dropped on write. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000

interface ReminderRef {
  readonly id: string
  readonly startAt: string
}

type Dismissals = Record<string, number>

/** The dismissal key for one occurrence at one start time. */
export function reminderDismissalKey(reminder: ReminderRef): string {
  return `${reminder.id}@${reminder.startAt}`
}

function readDismissals(): Dismissals {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(REMINDER_DISMISSALS_KEY) ?? '{}')
    if (typeof parsed !== 'object' || parsed === null) return {}
    const kept: Dismissals = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number') kept[key] = value
    }
    return kept
  } catch {
    return {}
  }
}

/** Whether this occurrence's reminder was dismissed or opened on this device. */
export function isReminderDismissed(reminder: ReminderRef): boolean {
  return reminderDismissalKey(reminder) in readDismissals()
}

/** Remembers the dismissal on this device; never throws (storage may be blocked). */
export function dismissReminder(reminder: ReminderRef, now: Date = new Date()): void {
  const cutoff = now.getTime() - KEEP_MS
  const kept: Dismissals = {}
  for (const [key, startMs] of Object.entries(readDismissals())) {
    if (startMs >= cutoff) kept[key] = startMs
  }
  kept[reminderDismissalKey(reminder)] = Date.parse(reminder.startAt)
  try {
    window.localStorage.setItem(REMINDER_DISMISSALS_KEY, JSON.stringify(kept))
  } catch {
    // Storage blocked or full: the reminder stays hidden until the next load.
  }
}
