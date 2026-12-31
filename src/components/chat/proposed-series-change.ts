import type { ConfirmOutcome, ConfirmRefusal } from '@/components/chat/confirm-card'
import { noticeActionError } from '@/lib/action-error-notice'
import type {
  ConfirmSeriesChangeResult,
  SeriesChangeCard,
  SeriesChangeRefusal,
  SeriesConfirmInput,
} from '@/lib/chat/series-change'
import { editedPlansLine, type EditedPlanSession } from '@/lib/edited-plans'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import { confirmProposedSeriesChanges } from '@/server/actions/chat-action'

// How a series card's change is made, one card at a time or as "Confirm all",
// and how each answer becomes the card's outcome. Only the series, the version,
// the changes and the sessions agreed to go back; the server rechecks the rest.

/** What the card says for each refusal. */
const REFUSAL_LINES: Readonly<Record<SeriesChangeRefusal, string>> = Object.freeze({
  missing: "That series isn't on your calendar any more. Ask Cy again.",
  merged: 'That series was merged into another one. Ask Cy again.',
  fixed: "That series is fixed, so Cy can't change it. You can on the Events page.",
  changed: 'This series changed since. Ask Cy again.',
  invalid: "This change can't be made as Cy wrote it. Ask Cy again.",
  failed: "Couldn't make the change. Try again.",
})

export interface SeriesRefusal extends ConfirmRefusal {
  /** Set when the change would lose these sessions' edited plans: "Save anyway" agrees to them. */
  readonly editedPlans?: readonly EditedPlanSession[]
}
export type SeriesOutcome = ConfirmOutcome<SeriesRefusal>

/** A card to confirm, and the refusal the person agreed to go on past. */
export interface SeriesConfirm {
  readonly card: SeriesChangeCard
  readonly agreed?: SeriesRefusal
}

const FAILED: SeriesRefusal = Object.freeze({ error: REFUSAL_LINES.failed })

function sent({ card, agreed }: SeriesConfirm): SeriesConfirmInput {
  const { seriesId, version, changes } = card
  const sessions = agreed?.editedPlans
  return {
    seriesId,
    version,
    changes,
    ...(sessions !== undefined && { replaceEditedPlans: sessions.map(({ id }) => id) }),
  }
}

/** A card's outcome from the server's answer for it; no answer is a failure. */
function answered(made: ConfirmSeriesChangeResult | undefined): SeriesOutcome {
  if (made === undefined) return FAILED
  if ('done' in made) return 'done'
  if (made.refused === 'edited_plans') {
    const { sessions } = made
    return {
      error: `${editedPlansLine(sessions.length)} Nothing was saved.`,
      editedPlans: sessions,
    }
  }
  if (made.refused === 'blocked') return { error: made.message }
  // An older tab may not know a newer server's code.
  return { error: REFUSAL_LINES[made.refused] ?? REFUSAL_LINES.failed }
}

/**
 * Makes every listed card's change in one call, and answers each card's outcome
 * in order. A refusal of the whole list, or a thrown error (noticed once), is
 * every card's outcome.
 */
export async function makeSeriesChanges(
  confirms: readonly SeriesConfirm[],
): Promise<readonly SeriesOutcome[]> {
  let each: SeriesOutcome
  try {
    const made = await confirmProposedSeriesChanges(confirms.map(sent))
    if ('results' in made) return confirms.map((_, i) => answered(made.results[i]))
    each = 'error' in made ? { error: SIGNED_OUT_NOTICE } : answered(made)
  } catch (error) {
    // Signed out or an older build: the notice says what to do, and the card
    // stays open to confirm again once that is done.
    each = noticeActionError(error) ? 'open' : FAILED
  }
  return confirms.map(() => each)
}
