import { sql, type SQL } from 'drizzle-orm'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'

// Which chats are walk-throughs (cybond-specs#5): conditions for a query on
// `conversations`. They bind no user: the query they are part of must. Table
// and columns are written out, so the inner table keeps its own names.

/** A chat opened by "Walk me through it": it holds the row tying it to a session. */
export function isWalkChat(): SQL<boolean> {
  return sql<boolean>`exists (select 1 from messages marker where marker.conversation_id = conversations.id and marker.role = ${SESSION_LINK_ROLE})`
}

/** Whether a chat holds any row but that one: someone wrote in it. */
export function isUsedChat(): SQL<boolean> {
  return sql<boolean>`exists (select 1 from messages turn where turn.conversation_id = conversations.id and turn.role <> ${SESSION_LINK_ROLE})`
}

/** A walk-through nobody wrote in yet. */
export function isUnusedWalk(): SQL {
  return sql`(${isWalkChat()} and not ${isUsedChat()})`
}
