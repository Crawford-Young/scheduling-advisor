'use server'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { conversationTitleFrom } from '@/lib/chat/conversation-title'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import { readyWalk, WALK_REFUSALS, type WalkRefused } from '@/lib/chat/session-walk'
import { NO_TOKENS_ERROR } from '@/lib/day-check-in'
import { logger } from '@/lib/logger'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { checkInResultsSchema, sessionRouteSchema } from '@/lib/schemas/session-plan'
import { saveCheckIn } from '@/server/actions/check-ins'
import { conversationExpiryFromNow } from '@/server/queries/conversation-expiry'
import { getTokenBalance } from '@/server/queries/tokens'
import { findWalkChat, readSessionWalk } from '@/server/session-walk'

// "Walk me through it" (cybond-specs#5). THREAT MODEL: every export here is a
// client-callable POST endpoint. Identity comes ONLY from auth() inside each
// function; the client supplies the event id and what the card shows, and
// every read binds the session user, so a caller can never open a chat about,
// or check in on, someone else's session. No export takes a userId.

const START_FAILED = 'Failed to start the chat'
const SAVE_FAILED = 'Failed to save check-in'
const INVALID_CARD = 'This card is not valid. Ask Cy to check it in again.'
const MOVED = 'This session has moved since Cy made this card. Ask Cy to check it in again.'
const PLAN_CHANGED = 'The plan has changed since Cy made this card. Ask Cy to check it in again.'
// The chat route refuses a run below one credit; a walk-through is one.
const MIN_WALK_CREDITS = 1

interface ChatStarted {
  readonly data: { readonly id: string }
}

/**
 * A card that can never be saved, however often it is retried: its session is
 * `gone`, or is still there and `changed` since the card was made.
 */
interface CardRefused extends WalkRefused {
  readonly refused: 'gone' | 'changed'
}

type WalkCheckInSave = Awaited<ReturnType<typeof saveCheckIn>> | CardRefused

const eventIdSchema = z.guid()

const saveWalkCheckInSchema = z.strictObject({
  eventId: eventIdSchema,
  startAt: z.iso.datetime(),
  planVersion: z.string().min(1),
  routeId: sessionRouteSchema.shape.id,
  results: checkInResultsSchema,
})

/**
 * Opens a chat bound to one of the caller's own sessions: a `check_in`
 * conversation and the marker row naming the event, in one batch. It leads to a
 * model run, so it FAILS CLOSED like `startReflectionChat`: no token, an
 * unreadable balance or a down limiter all refuse. A session has one walk at a
 * time: a live one the caller already wrote in is opened again, and an unused
 * one is refreshed as `openNewConversation` does, so taps pile up no empty chats.
 */
export async function startSessionWalk(eventId: unknown): Promise<ChatStarted | WalkRefused> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const userId = session.user.id
  const parsedId = eventIdSchema.safeParse(eventId)
  if (!parsedId.success) return { error: WALK_REFUSALS.gone }

  let balance: number
  try {
    balance = await getTokenBalance(userId)
  } catch (error) {
    logger.error({ error }, 'startSessionWalk balance read failed')
    return { error: 'Could not check your tokens' }
  }
  if (balance < MIN_WALK_CREDITS) return { error: NO_TOKENS_ERROR }

  const limit = await checkRateLimit(userId, { failClosed: true })
  if (limit === 'unavailable') return { error: UNAVAILABLE_MESSAGE }
  if (limit === 'limited') return { error: 'Too many requests' }

  try {
    const walk = readyWalk(await readSessionWalk(userId, parsedId.data))
    if ('error' in walk) return walk
    const title = conversationTitleFrom(`Walk-through: ${walk.title}`)
    const existing = await findWalkChat(userId, walk.eventId)
    if (existing !== null) {
      if (!existing.used) await refreshUnusedWalk(userId, existing.id, title)
      return { data: { id: existing.id } }
    }
    const id = randomUUID()
    await db.batch([
      db.insert(conversations).values({
        id,
        userId,
        type: 'check_in',
        title,
        expiresAt: conversationExpiryFromNow(),
      }),
      db
        .insert(messages)
        .values({ conversationId: id, role: SESSION_LINK_ROLE, content: walk.eventId }),
    ])
    return { data: { id } }
  } catch (error) {
    logger.error({ error }, 'startSessionWalk failed')
    return { error: START_FAILED }
  }
}

/** An unused walk, as a new one would be: a full term, today's title, the default tier. */
async function refreshUnusedWalk(userId: string, id: string, title: string): Promise<void> {
  await db
    .update(conversations)
    .set({
      title,
      expiresAt: conversationExpiryFromNow(),
      model: sql`default`,
      updatedAt: new Date(),
    })
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
}

/** `error` for a card to show with no Retry. */
function cardRefused(error: string): CardRefused {
  return { error, refused: error === WALK_REFUSALS.gone ? 'gone' : 'changed' }
}

/**
 * Saves what a check-in card shows, through the session page's own
 * `saveCheckIn` and its validation. That action overwrites an earlier check-in
 * and knows nothing of the card's age, so this first refuses a session that is
 * gone, already checked in, moved or on an edited plan. Those carry `refused`:
 * trying again can't help. Every other error may be temporary.
 */
export async function saveWalkCheckIn(input: unknown): Promise<WalkCheckInSave> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const parsed = saveWalkCheckInSchema.safeParse(input)
  if (!parsed.success) return cardRefused(INVALID_CARD)
  const { eventId, startAt, planVersion, routeId, results } = parsed.data

  try {
    const walk = readyWalk(await readSessionWalk(session.user.id, eventId))
    if ('error' in walk) return cardRefused(walk.error)
    if (walk.startAt.getTime() !== Date.parse(startAt)) return cardRefused(MOVED)
    if (walk.planVersion !== planVersion) return cardRefused(PLAN_CHANGED)
  } catch (error) {
    logger.error({ eventId, error }, 'saveWalkCheckIn read failed')
    return { error: SAVE_FAILED }
  }
  return saveCheckIn({ eventId, routeId, results })
}
