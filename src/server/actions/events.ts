'use server'
import {
  createEventFor,
  deleteEventFor,
  updateEventFor,
  type DeleteEventResult,
  type EventResult,
} from '@/server/core/events'
import { sessionUserId } from '@/server/session-user'

// Thin wrappers (cybond-specs#37): identity comes only from auth() (through
// sessionUserId, which also runs the shared limiter), then the shared core in
// src/server/core/events.ts does the validation and the write. Every export is
// a client-callable POST endpoint and takes no userId.

export async function createEvent(input: unknown): Promise<EventResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return createEventFor(userId, input)
}

export async function updateEvent(input: unknown): Promise<EventResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return updateEventFor(userId, input)
}

export async function deleteEvent(input: unknown): Promise<DeleteEventResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return deleteEventFor(userId, input)
}
