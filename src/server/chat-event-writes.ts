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
// authenticated session id (buildChatTools), never model input. Each write runs
// the shared limiter (fail open, as the action wrappers do), then the core with
// `{ unlessFixed: true }`, so the fixed check is in the statement's own WHERE
// and an event fixed in the app after any earlier read is still not touched
// (neon-http has no transactions). Under the same option the core's delete
// keeps a goal's done event. tests/unit/server-core-boundary.test.ts holds this
// file to the MCP fixed rule.

/** Cy's words for a fixed event it may not change or delete. */
export const CHAT_FIXED_REFUSAL = 'That event is fixed; you can change it yourself.'
/** Cy's words for a goal's done event it may not delete. */
export const CHAT_GOAL_DONE_REFUSAL =
  'That event marks one of your goals as done; you can delete it in the app.'

const TOO_MANY_REQUESTS = 'Too many requests'

const UNLESS_FIXED: Readonly<WriteOptions> = Object.freeze({ unlessFixed: true })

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
 * Every `ChatEventUpdate` key besides `id`, the ones coreUpdateInput forwards.
 * A test ties this list to the updateEvent tool schema (`addDetails` arrives as
 * `details`), and the type check below ties it to the interface.
 */
export const CHAT_EVENT_UPDATE_KEYS = [
  'title',
  'startAt',
  'endAt',
  'allDay',
  'color',
  'location',
  'description',
  'status',
  'details',
] as const satisfies readonly (keyof ChatEventUpdate)[]

// Compile-time: a key added to ChatEventUpdate but not listed above is a type error.
type UnlistedUpdateKey = Exclude<
  keyof ChatEventUpdate,
  'id' | (typeof CHAT_EVENT_UPDATE_KEYS)[number]
>
const ALL_UPDATE_KEYS_LISTED: [UnlistedUpdateKey] extends [never] ? true : never = true
void ALL_UPDATE_KEYS_LISTED

/** The core's input built field by field, so no other key a caller holds can reach it. */
function coreUpdateInput(update: ChatEventUpdate): Record<string, unknown> {
  const input: Record<string, unknown> = { id: update.id }
  for (const key of CHAT_EVENT_UPDATE_KEYS) {
    if (update[key] !== undefined) input[key] = update[key]
  }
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
): Promise<EventResult> {
  if ((await checkRateLimit(userId)) === 'limited') return { error: TOO_MANY_REQUESTS }
  return inCysWords(await updateEventFor(userId, coreUpdateInput(update), UNLESS_FIXED))
}

/** Deletes one of `userId`'s events unless it is fixed or a goal's done event. */
export async function deleteChatEvent(userId: string, id: string): Promise<DeleteEventResult> {
  if ((await checkRateLimit(userId)) === 'limited') return { error: TOO_MANY_REQUESTS }
  return inCysWords(await deleteEventFor(userId, { id }, UNLESS_FIXED))
}
