// The answer to a series change that would take a hand-edited session plan off
// the schedule, and the save that agrees to it. Pure and client-safe.
import { z } from 'zod'

export const EDITED_PLANS_ERROR =
  'This change would lose the edited plan on these sessions. Nothing was saved.'

/** The same for the person, with how many: a narrow screen cuts the list off after a few. */
export function editedPlansLine(count: number): string {
  const which = count === 1 ? 'this session' : `these ${count} sessions`
  return `This change would lose the edited plan on ${which}.`
}

/** Above any series' upcoming sessions; only bounds the input. */
const MAX_AGREED_SESSIONS = 1000

/** The sessions whose edited plan the person agreed to lose. */
export const replaceEditedPlansSchema = z.array(z.uuid()).max(MAX_AGREED_SESSIONS).optional()

export interface EditedPlanSession {
  readonly id: string
  readonly title: string
  /** The session's local date, YYYY-MM-DD. */
  readonly date: string
  /** When a timed session starts, an ISO instant; null for an all-day one. */
  readonly startAt: string | null
}

export interface EditedPlansRefusal {
  readonly error: typeof EDITED_PLANS_ERROR
  readonly editedPlans: readonly EditedPlanSession[]
}

/** The sessions a save's answer asks about; null for any other answer. */
export function editedPlansOf(result: object): readonly EditedPlanSession[] | null {
  return 'editedPlans' in result ? (result as EditedPlansRefusal).editedPlans : null
}
