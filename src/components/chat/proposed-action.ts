import type {
  ActionConfirmOutcome,
  ActionConfirmRefusal,
} from '@/components/chat/action-confirm-card'
import { noticeActionError } from '@/lib/action-error-notice'
import { ACTION_REFUSAL_LINES, actionRefusalLine } from '@/lib/chat/action-refusals'
import type { ActionCardFields } from '@/lib/chat/card-signal'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import { confirmProposedAction, confirmProposedActions } from '@/server/actions/chat-action'
import type { ConfirmChatActionResult } from '@/server/chat-action-writes'

// cybond-specs#52 and #50: how a versioned action card's change is made, one
// card at a time or as "Confirm all", and how each answer becomes the card's
// outcome. Only the target, the operation, the version, the changes and the
// card's sharing mark go back; the server rechecks the event (owner, fixed,
// unchanged since) and trusts nothing else. A card shows its own line for an
// answer, never a server string.

/** The fields of a versioned `proposeAction` output the card sends back. */
export interface ProposedAction {
  readonly entityId: unknown
  readonly operation: unknown
  readonly version: string
  readonly changes?: unknown
  readonly sharingAsked?: unknown
}

/** A versioned `proposeAction` output as its card shows it. */
export interface ProposedActionCard extends ProposedAction, ActionCardFields {
  readonly entityType: 'habit' | 'goal' | 'event'
}

function sent({ entityId, operation, version, changes, sharingAsked }: ProposedAction): object {
  return {
    entityId,
    operation,
    version,
    ...(operation === 'update' && changes !== undefined && { changes }),
    ...(operation === 'update' && sharingAsked !== undefined && { sharingAsked }),
  }
}

/** A card's outcome from the server's answer for it; no answer is a failure. */
function answered(made: ConfirmChatActionResult | undefined): ActionConfirmOutcome {
  if (made !== undefined && 'done' in made) return 'done'
  return { error: actionRefusalLine(made?.refused) }
}

function unauthorized(error: string): ActionConfirmRefusal {
  return {
    error: error === SIGNED_OUT_ACTION_MESSAGE ? SIGNED_OUT_NOTICE : ACTION_REFUSAL_LINES.failed,
  }
}

/** A thrown error the notice did not take: the card shows the failure line. */
const UNNOTICED: ActionConfirmRefusal = { error: ACTION_REFUSAL_LINES.failed }

/** Makes the change one versioned action card proposed. */
export async function makeProposedAction(proposal: ProposedAction): Promise<ActionConfirmOutcome> {
  try {
    const made = await confirmProposedAction(sent(proposal))
    return 'error' in made ? unauthorized(made.error) : answered(made)
  } catch (error) {
    // Signed out or an older build: the notice says what to do, and the card
    // stays open to confirm again once that is done.
    return noticeActionError(error) ? 'open' : UNNOTICED
  }
}

/**
 * "Confirm all": makes every listed card's change in one call, and answers
 * each card's outcome in order. A refusal of the whole batch, or a thrown
 * error (noticed once), is every card's outcome.
 */
export async function makeProposedActions(
  proposals: readonly ProposedAction[],
): Promise<ActionConfirmOutcome[]> {
  let each: ActionConfirmOutcome
  try {
    const made = await confirmProposedActions(proposals.map(sent))
    if ('results' in made) return proposals.map((_, i) => answered(made.results[i]))
    each = 'error' in made ? unauthorized(made.error) : answered(made)
  } catch (error) {
    each = noticeActionError(error) ? 'open' : UNNOTICED
  }
  return proposals.map(() => each)
}
