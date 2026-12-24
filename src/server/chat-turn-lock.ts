import { redis } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { errorName } from '@/lib/log-error'
import { REPLY_PENDING_WINDOW_MS } from '@/lib/chat/reply-pending'

// cybond-specs#48: one Cy turn in flight per user. The balance is read before
// a turn and charged after it, so without this a user could start many turns
// on one credit. A plain server module (never 'use server'): the route passes
// the userId it got from auth(), and the chat page reads which conversation a
// turn is running in.

const KEY_PREFIX = 'chat-turn:'
// What the stored value holds: the conversation, then the turn's own token.
const VALUE_SEPARATOR = ':'
// Past the reply-pending window no turn can still be running, so a lock its
// release never reached (a function killed mid-turn) frees the user then.
const TTL_MARGIN_MS = 10_000

// An Upstash error can carry the command it failed on (the key, so the user
// id, and the value): only the class name of what was thrown is logged.
function logFailure(error: unknown, step: 'acquire' | 'release' | 'read' | 'clear'): void {
  logger.error({ errorName: errorName(error) }, `chat turn lock: ${step} failed`)
}

/** How long an unreleased lock lasts: just over the reply-pending window. */
export const CHAT_TURN_LOCK_TTL_MS = REPLY_PENDING_WINDOW_MS + TTL_MARGIN_MS

// Compare-and-delete in one step: a lock that lapsed and was taken by a newer
// turn holds another value, so the older turn's release leaves it alone.
const RELEASE_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`

/**
 * `held` (this turn may run; `release` ends it, and never throws), `busy`
 * (another turn of the user's is in flight) or `unavailable` (Redis failed:
 * the turn is refused, as a Cy turn spends model credits).
 */
export type ChatTurnLock =
  | { readonly status: 'held'; readonly release: () => Promise<void> }
  | { readonly status: 'busy' }
  | { readonly status: 'unavailable' }

function lockKey(userId: string): string {
  return `${KEY_PREFIX}${userId}`
}

/** Takes the user's turn lock for a turn in `conversationId`. Never throws. */
export async function acquireChatTurnLock(
  userId: string,
  conversationId: string,
): Promise<ChatTurnLock> {
  const key = lockKey(userId)
  const value = `${conversationId}${VALUE_SEPARATOR}${crypto.randomUUID()}`
  const release = async (): Promise<void> => {
    try {
      await redis.eval(RELEASE_SCRIPT, [key], [value])
    } catch (error) {
      logFailure(error, 'release')
    }
  }
  try {
    const set = await redis.set(key, value, { nx: true, px: CHAT_TURN_LOCK_TTL_MS })
    // #898: the client retries a request whose answer was lost, so a SET that
    // landed can answer null to its own retry. The key then holds this turn's
    // value, which no other turn can have written: the lock is this turn's.
    if (set !== 'OK' && (await redis.get<unknown>(key)) !== value) return { status: 'busy' }
  } catch (error) {
    logFailure(error, 'acquire')
    // #898: a SET that threw (or whose read-back did) may have landed. The
    // turn is refused either way, so the key is freed if it holds this turn's
    // own value, and the next try meets no lock; the release never throws.
    await release()
    return { status: 'unavailable' }
  }
  return { status: 'held', release }
}

/**
 * The conversation the user's turn is running in, or null when none is. For
 * display only, so a failed read is null: the route refuses a second turn on
 * its own. Never throws.
 */
export async function getChatTurnInFlight(userId: string): Promise<string | null> {
  try {
    const value = await redis.get<unknown>(lockKey(userId))
    if (typeof value !== 'string') return null
    // split always yields at least one part: the conversation.
    const [conversationId] = value.split(VALUE_SEPARATOR, 1) as [string]
    return conversationId
  } catch (error) {
    logFailure(error, 'read')
    return null
  }
}

/**
 * Drops the user's turn lock whatever turn holds it: only for an account that
 * has just been deleted, whose turns can store nothing more. Never throws; a
 * lock left behind frees itself at its TTL.
 */
export async function clearChatTurnLock(userId: string): Promise<void> {
  try {
    await redis.del(lockKey(userId))
  } catch (error) {
    logFailure(error, 'clear')
  }
}
