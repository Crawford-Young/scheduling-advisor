// "Walk me through it" (cybond-specs#5): the session a chat was opened for is
// one marker row in `messages`, written with the conversation: this role, and
// the event's id as its content. Same shape as the cut-off marker, so no
// migration. Client-safe, no server imports.

/**
 * The marker row's `messages.role`. Never 'user' or 'assistant', so
 * `toModelTurns` never replays it; the replayed history, the chat page and the
 * conversation list leave it out by name.
 */
export const SESSION_LINK_ROLE = 'session'
