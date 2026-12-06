// The first run (cybond-specs#16): three skippable steps that replace the
// empty calendar of a new user. Pure parts only; the read is
// `src/server/queries/first-run.ts`, the write `src/server/actions/first-run.ts`.

export const FIRST_RUN_STEP_COUNT = 3

/** Habit names offered in step 3; each seeds the new-habit dialog's title. */
export const HABIT_SUGGESTIONS = ['Workout', 'Read', 'Walk', 'Meditate', 'Stretch'] as const

/** Placed in Cy's composer by "Ask Cy to plan my week" (never sent for the user). */
export const PLAN_MY_WEEK_PROMPT = 'Plan my week'

const MINUTES_PER_HOUR = 60
const TIME_PAD_LENGTH = 2

interface FirstRunState {
  readonly firstRunDoneAt: Date | null
  readonly hasEvents: boolean
}

/**
 * True for a user who has neither finished nor skipped the first run AND has
 * no events. A user with any event is a returning user: the first run replaces
 * only an empty calendar, so it can never block them.
 */
export function needsFirstRun(state: FirstRunState): boolean {
  return state.firstRunDoneAt === null && !state.hasEvents
}

/** 545 → '09:05'. */
export function minutesToTimeString(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / MINUTES_PER_HOUR)
  const minutes = totalMinutes % MINUTES_PER_HOUR
  return `${String(hours).padStart(TIME_PAD_LENGTH, '0')}:${String(minutes).padStart(TIME_PAD_LENGTH, '0')}`
}

/** '09:05' → 545; a malformed value reads as midnight, never NaN. */
export function timeStringToMinutes(value: string): number {
  const [hours = 0, minutes = 0] = value.split(':').map((part) => Number(part) || 0)
  return hours * MINUTES_PER_HOUR + minutes
}

/** The same rule `updateWakeSleepSchema` enforces: wind-down after wake-up. */
export function isAwakeWindowValid(wakeMinutes: number, sleepMinutes: number): boolean {
  return sleepMinutes > wakeMinutes
}
