// The first run (cybond-specs#16): three skippable steps that replace the
// empty calendar of a new user. Pure parts only; the read is
// `src/server/queries/first-run.ts`, the write `src/server/actions/first-run.ts`.

import { minutesToTimeString, timeStringToMinutes } from '@/lib/time-of-day'

export const FIRST_RUN_STEP_COUNT = 3

/** Habit names offered in step 3; each seeds the new-habit dialog's title. */
export const HABIT_SUGGESTIONS = ['Workout', 'Read', 'Walk', 'Meditate', 'Stretch'] as const

/** Placed in Cy's composer by "Ask Cy to plan my week" (never sent for the user). */
export const PLAN_MY_WEEK_PROMPT = 'Plan my week'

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

const END_OF_DAY_MINUTES = 1440

/** A stored wind-down as the time field's 'HH:MM': the end of the day reads '00:00'. */
export function windDownTime(sleepMinutes: number): string {
  return minutesToTimeString(sleepMinutes % END_OF_DAY_MINUTES)
}

/** The time field's 'HH:MM' as a stored wind-down: '00:00' is the end of the day. */
export function windDownMinutes(value: string): number {
  return timeStringToMinutes(value) || END_OF_DAY_MINUTES
}

/** The same rule `updateWakeSleepSchema` enforces: wind-down after wake-up. */
export function isAwakeWindowValid(wakeMinutes: number, sleepMinutes: number): boolean {
  return sleepMinutes > wakeMinutes
}
