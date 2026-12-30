// How far a habit is through a week, as Today and the Habits tab both write it.

/** A habit with a larger weekly target gets the text without bars. */
const MAX_SEGMENTS = 7

export interface WeekProgress {
  readonly text: string
  /** How many bars to draw; null for text alone. */
  readonly segments: number | null
  readonly filled: number
}

/** "2 of 5 this week", or "2 this week" without a target; `week` names the week counted. */
export function weekProgress(count: number, target: number | null, week: string): WeekProgress {
  if (target === null) return { text: `${count} ${week}`, segments: null, filled: 0 }
  return {
    text: `${count} of ${target} ${week}`,
    segments: target > MAX_SEGMENTS ? null : target,
    filled: Math.min(count, target),
  }
}
