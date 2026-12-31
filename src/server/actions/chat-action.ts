'use server'

import { auth } from '@/auth'
import {
  confirmChatAction,
  confirmChatActions,
  type ConfirmChatActionResult,
  type ConfirmChatActionsResult,
} from '@/server/chat-action-writes'
import { confirmSeriesChanges } from '@/server/chat-series-changes'
import type { ConfirmSeriesChangesResult } from '@/lib/chat/series-change'

// Confirm on Cy's action card (cybond-specs#52, docs/agents/chat.md). Every
// export here is a client-callable POST: identity comes only from auth()
// inside the function, never from the input, and the plain module rechecks
// the proposal against the caller's own row before it writes. The shared
// limiter runs once per confirm, or once per "Confirm all" batch, in the plain
// module, before any read.

/** The answer without a session; the card says the person is signed out. */
interface ChatActionUnauthorized {
  readonly error: 'Unauthorized'
}

/** Makes the update or delete the card shows, as the signed-in user. */
export async function confirmProposedAction(
  input: unknown,
): Promise<ConfirmChatActionResult | ChatActionUnauthorized> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  return confirmChatAction(session.user.id, input)
}

/** "Confirm all": makes each change the cards show, as the signed-in user. */
export async function confirmProposedActions(
  items: unknown,
): Promise<ConfirmChatActionsResult | ChatActionUnauthorized> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  return confirmChatActions(session.user.id, items)
}

/** Confirm on one or several of Cy's series cards, as the signed-in user. */
export async function confirmProposedSeriesChanges(
  items: unknown,
): Promise<ConfirmSeriesChangesResult | ChatActionUnauthorized> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  return confirmSeriesChanges(session.user.id, items)
}
