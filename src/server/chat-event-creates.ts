import { checkRateLimit } from '@/lib/rate-limit-guard'
import { createEventsFor, type CreateEventsResult } from '@/server/core/create-events'
import { createEventFor, type EventResult } from '@/server/core/events'

// Cy's creates (createEvent and createEvents), beside its edits in
// `chat-event-writes.ts`. A plain server module, never 'use server': `userId`
// is the turn's own person, so a turn needs no session. Each counts against the
// shared limiter, which fails open here as it does for the actions.

const TOO_MANY_REQUESTS = { error: 'Too many requests' } as const

export async function createChatEvent(userId: string, input: unknown): Promise<EventResult> {
  if ((await checkRateLimit(userId)) === 'limited') return TOO_MANY_REQUESTS
  return createEventFor(userId, input)
}

export async function createChatEvents(
  userId: string,
  input: unknown,
): Promise<CreateEventsResult> {
  if ((await checkRateLimit(userId)) === 'limited') return TOO_MANY_REQUESTS
  return createEventsFor(userId, input)
}
