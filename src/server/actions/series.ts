'use server'
import {
  countKeptFixedOccurrencesFor,
  createDaySeriesFor,
  createSeriesFor,
  deleteSeriesFor,
  updateSeriesFor,
  type DeleteSeriesResult,
  type KeptFixedCountResult,
  type SeriesResult,
} from '@/server/core/series'
import { sessionUserId } from '@/server/session-user'

// Thin wrappers (cybond-specs#37): identity comes only from auth() (through
// sessionUserId, which also runs the shared limiter), then the shared core in
// src/server/core/series.ts does the validation and the write. Every export is
// a client-callable POST endpoint and takes no userId.

export async function createSeries(input: unknown): Promise<SeriesResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return createSeriesFor(userId, input)
}

/** A Shift drag across days (cybond-specs#26) as ONE weekly series. */
export async function createDaySeries(input: unknown): Promise<SeriesResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return createDaySeriesFor(userId, input)
}

export async function updateSeries(input: unknown): Promise<SeriesResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return updateSeriesFor(userId, input)
}

export async function deleteSeries(input: unknown): Promise<DeleteSeriesResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return deleteSeriesFor(userId, input)
}

/**
 * How many of one of the session user's series' upcoming occurrences a rule
 * change or "delete future" keeps because each is fixed on its own (#285).
 */
export async function countKeptFixedOccurrences(input: unknown): Promise<KeptFixedCountResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return countKeptFixedOccurrencesFor(userId, input)
}
