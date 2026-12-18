// cybond-specs#48: a chat turn runs to the end on the server even when the
// page that asked for it reloads or closes. These are the pure rules the chat
// route, the chat page and the client share for that: client-safe, no server
// imports.

/**
 * The chat route's `maxDuration`, in seconds. Next reads that export as a
 * literal, so the route spells it out and its test pins it to this value;
 * the turn deadline and the turn lock's TTL are checked against it.
 */
export const CHAT_ROUTE_MAX_DURATION_S = 300

/**
 * How long one chat turn may run before the route cuts it off. A client
 * disconnect no longer ends a turn, so this deadline is what bounds it. Like
 * `maxDuration`, it runs from the start of the request (#883): the route's
 * work before the model call (auth, the limiter, the lock, the stores, the
 * context reads) comes out of the turn (`turnDeadlineMs`), so the 30 s
 * between the two are left whole for the settle after the deadline.
 */
export const CHAT_TURN_DEADLINE_MS = 270_000

/**
 * The model call's timeout: what is left of the turn deadline for a request
 * that started at `startedAtMs`, when the call starts at `nowMs`. Never
 * negative, which AbortSignal.timeout refuses; zero cuts the turn at once.
 */
export function turnDeadlineMs(startedAtMs: number, nowMs: number): number {
  return Math.max(0, CHAT_TURN_DEADLINE_MS - (nowMs - startedAtMs))
}

// The settle after the deadline: the charge, the stored reply and the expiry
// bump, with room to spare.
const SETTLE_MARGIN_MS = 30_000

/**
 * How long after the user turn was stored a reply can still be arriving. No
 * turn outlives its deadline, so past this window a user turn with no reply
 * is one whose turn ended without one, never one still generating.
 */
export const REPLY_PENDING_WINDOW_MS = CHAT_TURN_DEADLINE_MS + SETTLE_MARGIN_MS

/** How often a reloaded page re-reads the conversation while the reply is pending. */
export const REPLY_POLL_INTERVAL_MS = 4_000

/** The most re-reads one page load makes: enough to cover the whole window. */
export const REPLY_POLL_LIMIT = Math.ceil(REPLY_PENDING_WINDOW_MS / REPLY_POLL_INTERVAL_MS)

/** The newest stored message of a conversation: who wrote it, and when. */
export interface NewestTurn {
  readonly role: string
  readonly createdAt: Date
}

/**
 * Whether the conversation's last turn is still being generated: its newest
 * row is the user's, a turn is in flight in this conversation (the route's
 * per-user turn lock, held from before the user row is stored until the turn
 * has ended: a stored reply, a refused or failed turn, the deadline, or a
 * throw), and the user turn is recent enough that it cannot have hit its
 * deadline yet. The lock is the turn's own signal: a title or model write
 * mid-turn moves `conversations.updated_at`, never the lock (#48 review).
 */
export function isReplyPending(
  newest: NewestTurn | undefined,
  turnInFlight: boolean,
  now: Date,
): boolean {
  if (!turnInFlight || newest?.role !== 'user') return false
  return now.getTime() - newest.createdAt.getTime() < REPLY_PENDING_WINDOW_MS
}
