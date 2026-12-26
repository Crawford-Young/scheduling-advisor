'use server'

import {
  addToSeriesFor,
  takeOutOfSeriesFor,
  undoAddToSeriesFor,
  type AddToSeriesResult,
  type TakeOutOfSeriesResult,
  type UndoAddToSeriesResult,
} from '@/server/core/series-added'
import { addedAtDeleteFor, type CountAddedEventsResult } from '@/server/core/series-added-delete'
import { sessionUserId } from '@/server/session-user'

// Thin wrappers over the core of "Add to series" (cybond-specs#46). Every
// export is a client-callable POST endpoint, so identity comes from the
// session alone.

export async function addToSeries(input: unknown): Promise<AddToSeriesResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return addToSeriesFor(userId, input)
}

export async function undoAddToSeries(input: unknown): Promise<UndoAddToSeriesResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return undoAddToSeriesFor(userId, input)
}

export async function takeOutOfSeries(input: unknown): Promise<TakeOutOfSeriesResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return takeOutOfSeriesFor(userId, input)
}

/** What a series' delete question says of the events added to it. */
export async function countAddedEvents(seriesId: unknown): Promise<CountAddedEventsResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return { data: await addedAtDeleteFor(userId, seriesId) }
}
