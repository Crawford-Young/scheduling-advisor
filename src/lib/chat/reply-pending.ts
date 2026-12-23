// cybond-specs#48: a chat turn runs to the end on the server even when the
// page that asked for it reloads or closes. These are the pure rules the chat
// route, the chat page and the client share for that: client-safe, no server
// imports.
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'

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
 * How long after its turn started a reply can still be arriving: no turn
 * outlives its deadline and settle. The turn lock's TTL is built on it.
 */
export const REPLY_PENDING_WINDOW_MS = CHAT_TURN_DEADLINE_MS + SETTLE_MARGIN_MS

/** How often a reloaded page re-reads the conversation while the reply is pending. */
export const REPLY_POLL_INTERVAL_MS = 4_000

const LOCK_MARGIN_MS = 10_000

/**
 * How long an unreleased turn lock lasts: just over the window. Past it no turn
 * can still be running, so a lock its release never reached (a function killed
 * mid-turn) frees the user then.
 */
export const CHAT_TURN_LOCK_TTL_MS = REPLY_PENDING_WINDOW_MS + LOCK_MARGIN_MS

/** The most re-reads one page load makes: enough to outlast a lock a crash left behind. */
export const REPLY_POLL_LIMIT = Math.ceil(CHAT_TURN_LOCK_TTL_MS / REPLY_POLL_INTERVAL_MS)

/** Who wrote the newest stored message of a conversation. */
export interface NewestTurn {
  readonly role: string
}

/**
 * Whether the conversation's last turn is still being generated: a turn is in
 * flight in this conversation (the route's per-user turn lock, held from
 * before the user row is stored until the turn has ended: a stored reply, a
 * refused or failed turn, the deadline, or a throw) and its newest row is not
 * a reply. That row is the user's, or the cut-off marker of the turn a Retry
 * is running again (#898): a Retry stores no row of its own, so the row's age
 * says nothing. The lock lapses by itself, so one a crash left behind stops
 * reading as pending. A title or model write mid-turn moves
 * `conversations.updated_at`, never the lock (#48 review).
 */
export function isReplyPending(newest: NewestTurn | undefined, turnInFlight: boolean): boolean {
  return turnInFlight && (newest?.role === 'user' || newest?.role === CUT_OFF_ROLE)
}
