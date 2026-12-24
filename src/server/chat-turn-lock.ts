import { redis } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { errorName } from '@/lib/log-error'
import { REPLY_PENDING_WINDOW_MS } from '@/lib/chat/reply-pending'
import { acquireRedisLock, type RedisLock } from '@/server/redis-lock'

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

const LOCK_NAME = 'chat turn lock'

// An Upstash error can carry the command it failed on (the key, so the user
// id): only the class name of what was thrown is logged.
function logFailure(error: unknown, step: 'read' | 'clear'): void {
  logger.error({ errorName: errorName(error) }, `${LOCK_NAME}: ${step} failed`)
}

/** How long an unreleased lock lasts: just over the reply-pending window. */
export const CHAT_TURN_LOCK_TTL_MS = REPLY_PENDING_WINDOW_MS + TTL_MARGIN_MS

/**
 * `held` (this turn may run; `release` ends it, and never throws), `busy`
 * (another turn of the user's is in flight) or `unavailable` (Redis failed:
 * the turn is refused, as a Cy turn spends model credits).
 */
export type ChatTurnLock = RedisLock

function lockKey(userId: string): string {
  return `${KEY_PREFIX}${userId}`
}

/** Takes the user's turn lock for a turn in `conversationId`. Never throws. */
export async function acquireChatTurnLock(
  userId: string,
  conversationId: string,
): Promise<ChatTurnLock> {
  return acquireRedisLock({
    key: lockKey(userId),
    value: `${conversationId}${VALUE_SEPARATOR}${crypto.randomUUID()}`,
    ttlMs: CHAT_TURN_LOCK_TTL_MS,
    name: LOCK_NAME,
  })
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
