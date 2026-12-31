'use server'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { conversationTitleFrom } from '@/lib/chat/conversation-title'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import { applyPlanChange, planChangeSchema } from '@/lib/chat/plan-change'
import { planContentVersion } from '@/lib/chat/plan-change-proposal'
import {
  readyWalk,
  type SessionWalk,
  WALK_REFUSALS,
  type WalkRefused,
} from '@/lib/chat/session-walk'
import { everyChange } from '@/lib/check-in-merge'
import { NO_TOKENS_ERROR } from '@/lib/day-check-in'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { NOT_FOUND, PLAN_CHANGED as PLAN_CHANGED_BY_THEN } from '@/lib/refusals'
import { checkInResultsSchema, sessionRouteSchema } from '@/lib/schemas/session-plan'
import { saveCheckInChanges } from '@/server/actions/check-ins'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import { conversationExpiryFromNow } from '@/server/queries/conversation-expiry'
import { getTokenBalance } from '@/server/queries/tokens'
import { sessionUserId } from '@/server/session-user'
import { findWalkChat, readSessionWalk } from '@/server/session-walk'

// "Walk me through it" (cybond-specs#5, #2). THREAT MODEL: every export here is a
// client-callable POST endpoint. Identity comes ONLY from auth() inside each
// function; the client supplies the event id and what the card shows, and
// every read binds the session user, so a caller can never open a chat about,
// check in on or change the plan of someone else's session. No export takes a userId.

const START_FAILED = 'Failed to start the chat'
const SAVE_FAILED = 'Failed to save check-in'
const CHANGE_FAILED = 'Failed to save the change'
/** What a card that can't be saved says, ending in what to ask Cy for. */
const refusalsAsking = (ask: string) => ({
  invalid: `This card is not valid. ${ask}`,
  moved: `This session has moved since Cy made this card. ${ask}`,
  planChanged: `The plan has changed since Cy made this card. ${ask}`,
})
const CHECK_IN_CARD = refusalsAsking('Ask Cy to check it in again.')
const PLAN_CARD = refusalsAsking('Ask Cy for the change again.')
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

interface PlanChangeSaved {
  readonly data: { readonly success: true }
}

/** The card reads only that it was saved, so the stored results are no part of its answer's type. */
interface WalkCheckInSaved {
  readonly data: { readonly savedAt: string }
}

interface WalkCheckInFailed {
  readonly error: unknown
}

type WalkCheckInSave = WalkCheckInSaved | WalkCheckInFailed | CardRefused

const eventIdSchema = z.guid()

const saveWalkCheckInSchema = z.strictObject({
  eventId: eventIdSchema,
  startAt: z.iso.datetime(),
  planVersion: z.string().min(1),
  routeId: sessionRouteSchema.shape.id,
  results: checkInResultsSchema,
})

/** The card's own fields that matter to a save. No plan: the server makes that itself. */
const saveWalkPlanChangeSchema = z.strictObject({
  eventId: eventIdSchema,
  startAt: z.iso.datetime(),
  planVersion: z.string().min(1),
  afterVersion: z.string().min(1),
  change: planChangeSchema,
  newIds: z.array(z.guid()),
})
type PlanChangeCard = z.infer<typeof saveWalkPlanChangeSchema>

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
    logger.error(
      { userId, errorName: errorName(unwrapQueryError(error)) },
      'startSessionWalk balance read failed',
    )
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
    logger.error(
      { userId, eventId: parsedId.data, errorName: errorName(unwrapQueryError(error)) },
      'startSessionWalk failed',
    )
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
 * `saveCheckInChanges` and its validation. That action saves over an earlier
 * check-in and knows nothing of the card's age, so this first refuses a session that is
 * gone, already checked in, moved or on an edited plan. Those carry `refused`:
 * trying again can't help. Every other error may be temporary.
 */
export async function saveWalkCheckIn(input: unknown): Promise<WalkCheckInSave> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const parsed = saveWalkCheckInSchema.safeParse(input)
  if (!parsed.success) return cardRefused(CHECK_IN_CARD.invalid)
  const { eventId, startAt, planVersion, routeId, results } = parsed.data

  try {
    const walk = readyWalk(await readSessionWalk(session.user.id, eventId))
    if ('error' in walk) return cardRefused(walk.error)
    if (walk.startAt.getTime() !== Date.parse(startAt)) return cardRefused(CHECK_IN_CARD.moved)
    if (walk.planVersion !== planVersion) return cardRefused(CHECK_IN_CARD.planChanged)
  } catch (error) {
    logger.error(
      { userId: session.user.id, eventId, errorName: errorName(unwrapQueryError(error)) },
      'saveWalkCheckIn read failed',
    )
    return { error: SAVE_FAILED }
  }
  // The card is the person's whole answer, its route included.
  const changed = everyChange(results)
  return saveCheckInChanges({ eventId, routeId, routeChanged: true, results, changed })
}

/**
 * Whether a card's change is already in the session's own plan. A series plan
 * that happens to read the same doesn't count: a later series edit would
 * replace it.
 */
function hasChange(walk: SessionWalk | null, { afterVersion }: PlanChangeCard): boolean {
  return walk !== null && walk.ownPlan && planContentVersion(walk.plan) === afterVersion
}

/**
 * Saves the change a plan card shows (cybond-specs#2), through the hand
 * editor's own `saveSessionPlanFor`: this session only, marked as edited by
 * hand. The new plan is made here, from the stored plan, by the rules that made
 * the card (`applyPlanChange`); the card brings only what to change. It saves
 * nothing for a session that is gone, checked in, moved, on another plan than
 * the card's (its item numbers may have shifted) or without a walk-through of
 * the caller's. A change that is in already answers as saved, so a second tap
 * or a Retry never applies it twice.
 */
export async function saveWalkPlanChange(
  input: unknown,
): Promise<PlanChangeSaved | WalkRefused | CardRefused> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = saveWalkPlanChangeSchema.safeParse(input)
  if (!parsed.success) return cardRefused(PLAN_CARD.invalid)
  const card = parsed.data
  const { eventId } = card
  const done: PlanChangeSaved = { data: { success: true } }

  try {
    const [session, chat] = await Promise.all([
      readSessionWalk(userId, eventId),
      findWalkChat(userId, eventId),
    ])
    if (session !== null && chat === null) return cardRefused(PLAN_CARD.invalid)
    if (hasChange(session, card)) return done
    const walk = readyWalk(session)
    if ('error' in walk) return cardRefused(walk.error)
    if (walk.startAt.getTime() !== Date.parse(card.startAt)) return cardRefused(PLAN_CARD.moved)
    if (walk.planVersion !== card.planVersion) return cardRefused(PLAN_CARD.planChanged)
    const applied = applyPlanChange(walk.plan, card.change, card.newIds)
    if ('error' in applied) return cardRefused(applied.error)

    const saved = await saveSessionPlanFor(userId, { eventId, base: walk.plan, plan: applied.plan })
    if (!('error' in saved)) return done
    if (saved.error === NOT_FOUND) return cardRefused(WALK_REFUSALS.gone)
    if (saved.error === PLAN_CHANGED_BY_THEN) {
      const isSaved = hasChange(await readSessionWalk(userId, eventId), card)
      return isSaved ? done : cardRefused(PLAN_CARD.planChanged)
    }
    return { error: typeof saved.error === 'string' ? saved.error : CHANGE_FAILED }
  } catch (error) {
    logger.error(
      { userId, eventId, errorName: errorName(unwrapQueryError(error)) },
      'saveWalkPlanChange failed',
    )
    return { error: CHANGE_FAILED }
  }
}
