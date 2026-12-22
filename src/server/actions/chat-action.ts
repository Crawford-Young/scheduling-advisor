'use server'

import { auth } from '@/auth'
import { confirmChatAction, type ConfirmChatActionResult } from '@/server/chat-action-writes'

// Confirm on Cy's action card (cybond-specs#52, docs/agents/chat.md). Every
// export here is a client-callable POST: identity comes only from auth()
// inside the function, never from the input, and the plain module rechecks
// the proposal against the caller's own row before it writes. The shared
// limiter runs once per confirm, in the plain module, before that read.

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
