import { isReplyPending } from '@/lib/chat/reply-pending'
import { getChatTurnInFlight } from '@/server/chat-turn-lock'
import { getNewestTurn } from '@/server/queries/chat-turns'

/**
 * cybond-specs#48 for the popup (#899, #872) and the phone app: whether the
 * caller's reply in this conversation is still being generated, by the chat
 * page's own rule and signal. The lock is read first, on its own, as the page
 * reads it: a turn that ends between the two reads then shows its reply (the
 * caller reads the messages after this), never a lone user turn read as not
 * pending. A plain module: `userId` is the caller's verified id.
 */
export async function readReplyPending(userId: string, conversationId: string): Promise<boolean> {
  const inFlightConversation = await getChatTurnInFlight(userId)
  const newestTurn = await getNewestTurn(userId, conversationId)
  return isReplyPending(newestTurn, inFlightConversation === conversationId)
}
