/**
 * A conversation deleted on the page (the reflections list), told to whatever
 * else still shows it: the chat popup, which would otherwise send into it and
 * be refused. A window event, so it reaches this tab only.
 */
export const CONVERSATION_DELETED_EVENT = 'cy-conversation-deleted'

export interface ConversationDeletedDetail {
  readonly conversationId: string
}

export function announceConversationDeleted(conversationId: string): void {
  window.dispatchEvent(
    new CustomEvent<ConversationDeletedDetail>(CONVERSATION_DELETED_EVENT, {
      detail: { conversationId },
    }),
  )
}
