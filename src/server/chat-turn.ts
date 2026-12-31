import { and, eq, isNull } from 'drizzle-orm'
import type { z } from 'zod'
import { db } from '@/db'
import { conversations, users } from '@/db/schema'
import { isCardLine, isRecordOnlySignal } from '@/lib/chat/card-signal'
import { conversationTitleFrom } from '@/lib/chat/conversation-title'
import { MODEL_TIERS, type ModelTier, type ModelTierConfig } from '@/lib/chat/model-tiers'
import { getMode } from '@/lib/chat/modes'
import { SESSION_MODE } from '@/lib/chat/modes/session'
import { endsUnanswered } from '@/lib/chat/request-parts'
import type { chatRequestSchema } from '@/lib/schemas/chat'
import { safeLogError } from '@/server/chat-settle'
import { acquireChatTurnLock, getChatTurnInFlight } from '@/server/chat-turn-lock'
import { readTurnInputs } from '@/server/chat-turn-inputs'
import { startTurnRun, type RunningTurn } from '@/server/chat-turn-run'
import { readReplayHistory, readResentTurn, storeUserTurn } from '@/server/queries/chat-turns'
import { bumpConversationExpiryForUser } from '@/server/queries/conversation-expiry'
import { getTokenBalance } from '@/server/queries/tokens'
import { sessionLinkOf } from '@/server/session-walk'

// One turn of Cy, the same for every caller (docs/agents/chat.md): who may run
// it, the lock, the dedupe, the model call, the settle and the charge. A plain
// module, never 'use server' and never client-reachable: the caller has
// authenticated `userId` and run the limiter, failing closed, before it parsed
// the body. Nothing under here asks for a session or a cookie, so a caller
// with a bearer token gets the same turn (tests/unit/server/chat-turn.test.ts).

const MIN_CREDITS = 1

export interface ChatTurn {
  readonly userId: string
  readonly request: z.infer<typeof chatRequestSchema>
  /** When the request began: the turn's deadline counts from it, as `maxDuration` does (#883). */
  readonly requestStartedAt: number
  /** The person's IANA zone, read only by a turn that runs. */
  readonly readTimeZone: () => Promise<string>
  /** Refuses the walk-through of a session before anything is locked or stored. */
  readonly refuseWalkThrough?: boolean
  /**
   * An answered card's line with nothing to answer is only ever recorded, even
   * after a question with no reply, and a resent question is found past such lines.
   */
  readonly recordsCardLines?: boolean
}

/**
 * What became of a turn. Only `recorded` and `running` stored anything new, and
 * only `running` calls the model; every other kind left things as they were.
 */
export type ChatTurnOutcome =
  /** `userId` has no user row. */
  | { readonly kind: 'no_user' }
  /** No live conversation of theirs has that id. */
  | { readonly kind: 'not_found' }
  | { readonly kind: 'walk_through' }
  /** Another turn of theirs runs, in the conversation `inFlight` (null: not known). */
  | { readonly kind: 'busy'; readonly inFlight: string | null }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'out_of_tokens' }
  | { readonly kind: 'already_answered' }
  | { readonly kind: 'already_stored' }
  /** A card's line, stored for the next turn to read. Nothing answers it. */
  | { readonly kind: 'recorded' }
  | { readonly kind: 'running'; readonly turn: RunningTurn }

/** Runs one turn for `userId`. Throws only when a read or a write fails, with the lock freed. */
export async function runChatTurn({
  userId,
  request: { messages: incomingMessages, conversationId, trigger },
  requestStartedAt,
  readTimeZone,
  refuseWalkThrough = false,
  recordsCardLines = false,
}: ChatTurn): Promise<ChatTurnOutcome> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) })
  if (!user) return { kind: 'no_user' }

  // conversationId is a required uuid per chatRequestSchema, so it is always defined.
  // Ownership guard AND tier source: only the owning user's live conversation resolves.
  // A foreign, missing, or soft-deleted conversation yields no row (no message written).
  const [conversation] = await db
    .select({ model: conversations.model, sessionEventId: sessionLinkOf(conversationId) })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.userId, userId),
        isNull(conversations.deletedAt),
      ),
    )
  if (!conversation) return { kind: 'not_found' }
  // cybond-specs#5: a chat opened with "Walk me through it" carries the event it
  // was opened for and runs in the session mode, for good; every other chat is
  // the advisor's, unchanged.
  const { sessionEventId } = conversation
  if (sessionEventId && refuseWalkThrough) return { kind: 'walk_through' }
  const mode = sessionEventId ? SESSION_MODE : getMode('advisor')

  // cybond-specs#48: a turn outlives its request, so a Retry after a dropped
  // connection, or a second tab, could start a second paid turn while the
  // first still runs. One turn per user: taken before anything is stored, so
  // a refused POST stores, runs and charges nothing. Fails CLOSED like the
  // limiter: a lock that cannot be read refuses the turn. Every end of the
  // turn below frees it; its TTL is the backstop. The lock is per user, so the
  // 409 says whether the turn in flight is in this conversation (#48 review).
  const lock = await acquireChatTurnLock(userId, conversationId)
  if (lock.status === 'busy') {
    const inFlight = await getChatTurnInFlight(userId)
    return { kind: 'busy', inFlight }
  }
  if (lock.status === 'unavailable') {
    return { kind: 'unavailable' }
  }
  // A pre-existing row whose model is the removed 'haiku' (or otherwise unknown)
  // has no MODEL_TIERS entry — fall back to Sonnet ×1 so it bills correctly.
  const tierConfig: ModelTierConfig =
    MODEL_TIERS[conversation.model as ModelTier] ?? MODEL_TIERS.sonnet

  // messages is guaranteed non-empty (schema `.min(1)`), so the last element is defined.
  // The schema admits user turns only; only that one user turn is stored.
  const lastMessage = incomingMessages[incomingMessages.length - 1]!
  // cybond-specs#52: a card line that only records what its card already did
  // (a confirmed write, a denial with no reason) is stored for the next turn's
  // history and answered with no model call, so it reads no balance and is
  // never charged. It still takes the limiter, the lock and the dedupe below,
  // so the card-line queue's 409 retry and the one-row store hold for it too.
  // Set under the lock, below: a line sent past a question that failed or was
  // cut off takes the paid path, so its reply answers that question too.
  let recordOnly = false
  // The turn runs a question again whose reply was cut off, so the first try
  // may have saved some of what it asked: a Retry that finds its message
  // stored, or a Retry or a card line (a reasoned denial too) whose reply also
  // answers the question before it. A message as first typed is never one,
  // whatever its words.
  let retrying = false
  // A Retry after a refused or failed turn resends the user turn the first
  // request stored; storing it again doubles the question (#334, #353). A
  // Retry whose turn ended answered (a proxy's 502 after the route had the
  // POST, or a tab on an older bundle after a lost connection) is refused:
  // answering it would ask and charge twice; a reload shows the reply (#48
  // review). Only a Retry is checked, and only the newest rows of the
  // caller's own conversation count, so a typed message, even with the same
  // text, is always stored. The user row carries the client's own id for the
  // turn, which a Retry resends, so a Retry of an identical question
  // that was never stored is answered, not refused (#885). That id is unique
  // per conversation and the store is insert-first (#878): a POST of a
  // message already stored there (a resend after its reply landed, a stale
  // tab's Retry, two POSTs at once) stores, runs and charges nothing, by the
  // index alone, and is told so: its turn may or may not have been answered.
  // A user turn that fails to store leaves no turn: only the lock is freed.
  try {
    // The balance is read once, under the lock (#877): a read before it could
    // miss a turn that ended in between and spent the last credit. It still
    // runs before anything is stored or run. A read that throws refuses the
    // turn, like a store that fails below.
    const endsOnQuestion = async (): Promise<boolean> =>
      endsUnanswered(await readReplayHistory(conversationId, mode.historyWindow))
    const recordable = isRecordOnlySignal(lastMessage.content)
    const pastUnanswered =
      !(recordable && recordsCardLines) &&
      isCardLine(lastMessage.content) &&
      (await endsOnQuestion())
    recordOnly = recordable && !pastUnanswered
    if (!recordOnly && (await getTokenBalance(userId)) < MIN_CREDITS) {
      await lock.release()
      return { kind: 'out_of_tokens' }
    }
    const resent =
      trigger === 'regenerate-message'
        ? await readResentTurn(
            userId,
            conversationId,
            lastMessage.content,
            lastMessage.id,
            ...(recordsCardLines ? [{ pastRecordedLines: true }] : []),
          )
        : 'unstored'
    if (resent === 'answered') {
      await lock.release()
      return { kind: 'already_answered' }
    }
    // A Retry of a message refused before it was stored, sent past a question
    // whose reply was cut off. Read before this turn's own row is stored.
    const resentPastQuestion =
      !pastUnanswered &&
      trigger === 'regenerate-message' &&
      resent === 'unstored' &&
      (await endsOnQuestion())
    if (
      resent === 'unstored' &&
      !(await storeUserTurn(conversationId, lastMessage.content, lastMessage.id))
    ) {
      await lock.release()
      return { kind: 'already_stored' }
    }
    retrying = resent === 'stored' || pastUnanswered || resentPastQuestion
  } catch (err) {
    await lock.release()
    throw err
  }

  // Never throws: a failure, and a logger that throws while reporting it,
  // cannot skip what comes after (#460).
  const bumpExpiry = async (): Promise<void> => {
    try {
      // Titles an untitled conversation too, so a chat left while its first
      // reply streams still gets the title ChatSurface would give it (#237).
      await bumpConversationExpiryForUser(
        userId,
        conversationId,
        conversationTitleFrom(lastMessage.content),
      )
    } catch (err) {
      safeLogError('Failed to bump conversation expiry', err, { conversationId })
    }
  }
  // Every end of a turn bumps the conversation's expiry, then frees the lock
  // the chat page reads to tell a reply still in flight (#48): a settle does,
  // after its charge or its cut-off marker, and so does any end without one,
  // below. The release
  // never throws either. turnEnded resolves once the lock is free; the
  // browser's error part waits for it (#883, below).
  let markTurnEnded!: () => void
  const turnEnded = new Promise<void>((resolve) => {
    markTurnEnded = resolve
  })
  const endTurn = async (): Promise<void> => {
    await bumpExpiry()
    await lock.release()
    markTurnEnded()
  }
  // #48 review: a throw from here to the model call, streamText's own
  // included, ends the turn with no settle, so it ends on the way out; the
  // error is rethrown as before.
  const orEndTurn = async <T>(step: () => T | Promise<T>): Promise<T> => {
    try {
      return await step()
    } catch (err) {
      await endTurn()
      throw err
    }
  }
  if (recordOnly) {
    await endTurn()
    return { kind: 'recorded' }
  }
  const inputs = await orEndTurn(() =>
    readTurnInputs({
      userId,
      conversationId,
      sessionEventId,
      message: lastMessage.content,
      retrying,
      requestStartedAt,
      readTimeZone,
    }),
  )
  const turn = await orEndTurn(() =>
    startTurnRun({
      userId,
      conversationId,
      tierConfig,
      modeName: mode.name,
      maxSteps: mode.maxSteps,
      inputs,
      requestStartedAt,
      endTurn,
      turnEnded,
    }),
  )
  return { kind: 'running', turn }
}
