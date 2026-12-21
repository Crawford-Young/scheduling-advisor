/** The longest automatic conversation title, counted as `String.prototype.slice` counts. */
export const CONVERSATION_TITLE_MAX_LENGTH = 60

/**
 * A new conversation's automatic title: the opening of its first question.
 * Pure and client-safe: `ChatSurface` titles a chat by it after the first
 * reply, and the chat route by it at the end of every turn (#237), so a chat
 * left while its first reply streams gets the same title.
 */
export function conversationTitleFrom(question: string): string {
  return question.slice(0, CONVERSATION_TITLE_MAX_LENGTH)
}
