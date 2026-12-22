import { checkRateLimit } from '@/lib/rate-limit-guard'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import {
  FIXED_EVENT_ERROR,
  GOAL_DONE_EVENT_ERROR,
  deleteEventFor,
  updateEventFor,
  type DeleteEventResult,
  type EventResult,
  type WriteOptions,
} from '@/server/core/events'

// Cy's event update and delete (#257, docs/agents/chat.md). A PLAIN module,
// never 'use server' and never client-reachable: `userId` is the chat route's
// authenticated session id (buildChatTools), never model input, or the one the
// action card's confirm read from auth(). Each write runs the shared limiter
// (fail open, as the action wrappers do), then the core with
// `{ unlessFixed: true }`, so the fixed check is in the statement's own WHERE
// and an event fixed in the app after any earlier read is still not touched
// (neon-http has no transactions). Under the same option the core's delete
// keeps an active goal's done event (an archived goal's is deleted, #279).
// A card confirm is counted once, earlier and failing closed
// (countChatConfirm), so its write does not run the limiter again.
// tests/unit/server-core-boundary.test.ts holds this file to the MCP fixed rule.

/** Cy's words for a fixed event it may not change or delete. */
export const CHAT_FIXED_REFUSAL = 'That event is fixed; you can change it yourself.'
/** Cy's words for an active goal's done event it may not delete. */
export const CHAT_GOAL_DONE_REFUSAL =
  'That event marks one of your goals as done; you can delete it in the app.'

const TOO_MANY_REQUESTS = 'Too many requests'

const UNLESS_FIXED: Readonly<WriteOptions> = Object.freeze({ unlessFixed: true })

/**
 * Counts one card confirm against the shared limiter, before anything is read;
 * the write it leads to is then `counted`. Fails closed: false with no limiter.
 */
export async function countChatConfirm(userId: string): Promise<boolean> {
  return (await checkRateLimit(userId, { failClosed: true })) === 'ok'
}

/** Whether the write runs the limiter, or its caller already counted this request against it. */
export type ChatWriteCount = 'count' | 'counted'

async function overLimit(userId: string, count: ChatWriteCount): Promise<boolean> {
  return count === 'count' && (await checkRateLimit(userId)) === 'limited'
}

/** The keys Cy's updateEvent tool may change: no `fixed`, no visibility, no options. */
export interface ChatEventUpdate {
  readonly id: string
  readonly title?: string
  readonly startAt?: string
  readonly endAt?: string
  readonly allDay?: boolean
  readonly color?: string
  readonly location?: string
  readonly description?: string
  readonly status?: 'pending' | 'completed'
  readonly details?: readonly DetailBlock[]
}

/**
 * Every `ChatEventUpdate` key besides `id`, the ones coreUpdateInput forwards:
 * `satisfies` makes a key missing from or extra to the interface a type error,
 * and tests tie the list to the updateEvent tool schema (`addDetails` arrives
 * as `details`) and to the fields the update writes.
 */
const FORWARDED_UPDATE_KEYS = {
  title: true,
  startAt: true,
  endAt: true,
  allDay: true,
  color: true,
  location: true,
  description: true,
  status: true,
  details: true,
} as const satisfies Record<Exclude<keyof ChatEventUpdate, 'id'>, true>

export const CHAT_EVENT_UPDATE_KEYS = Object.keys(
  FORWARDED_UPDATE_KEYS,
) as readonly (keyof typeof FORWARDED_UPDATE_KEYS)[]

/**
 * The core's input built field by field, so no other key a caller holds can
 * reach it. Explicit assignments, not a loop: the boundary scan
 * (tests/unit/server-core-boundary.test.ts) reads each key it can see.
 */
function coreUpdateInput(update: ChatEventUpdate): Record<string, unknown> {
  const input: Record<string, unknown> = { id: update.id }
  if (update.title !== undefined) input.title = update.title
  if (update.startAt !== undefined) input.startAt = update.startAt
  if (update.endAt !== undefined) input.endAt = update.endAt
  if (update.allDay !== undefined) input.allDay = update.allDay
  if (update.color !== undefined) input.color = update.color
  if (update.location !== undefined) input.location = update.location
  if (update.description !== undefined) input.description = update.description
  if (update.status !== undefined) input.status = update.status
  if (update.details !== undefined) input.details = update.details
  return input
}

/** A core refusal in Cy's words; any other answer passes through unchanged. */
function inCysWords<T extends EventResult | DeleteEventResult>(result: T): T | { error: string } {
  if (!('error' in result)) return result
  if (result.error === FIXED_EVENT_ERROR) return { error: CHAT_FIXED_REFUSAL }
  if (result.error === GOAL_DONE_EVENT_ERROR) return { error: CHAT_GOAL_DONE_REFUSAL }
  return result
}

/** Updates one of `userId`'s events unless it is fixed (cybond-specs#9). */
export async function updateChatEvent(
  userId: string,
  update: ChatEventUpdate,
  count: ChatWriteCount = 'count',
): Promise<EventResult> {
  if (await overLimit(userId, count)) return { error: TOO_MANY_REQUESTS }
  return inCysWords(await updateEventFor(userId, coreUpdateInput(update), UNLESS_FIXED))
}

/** Deletes one of `userId`'s events unless it is fixed or an active goal's done event. */
export async function deleteChatEvent(
  userId: string,
  id: string,
  count: ChatWriteCount = 'count',
): Promise<DeleteEventResult> {
  if (await overLimit(userId, count)) return { error: TOO_MANY_REQUESTS }
  return inCysWords(await deleteEventFor(userId, { id }, UNLESS_FIXED))
}
