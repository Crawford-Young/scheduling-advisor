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
import { withSettingNow } from '@/server/details-setting'
import { cappedCopy } from '@/server/duplicate-sharing'
import { sessionUserId } from '@/server/session-user'

// Thin wrappers (cybond-specs#37): identity comes only from auth() (through
// sessionUserId, which also runs the shared limiter), then the shared core in
// src/server/core/series.ts does the validation and the write. Every export is
// a client-callable POST endpoint and takes no userId.

/**
 * One series. With `detailsFollowSetting: true`, or as a habit that names neither
 * that nor a level, its blocks follow the account's sharing setting as it is
 * stored now (`withSettingNow`). A Duplicate saved with Repeat on names its source,
 * as a one-off copy does, and is capped at it last.
 */
export async function createSeries(input: unknown): Promise<SeriesResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const filled = await withSettingNow(userId, input)
  return createSeriesFor(userId, await cappedCopy(userId, filled))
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
 * change (`kind: 'edit'`: fixed or Google-linked) or "delete future"
 * (`kind: 'delete'`: fixed on their own) keeps (#285, #481). The kind is plain
 * input; identity comes from the session only.
 */
export async function countKeptFixedOccurrences(input: unknown): Promise<KeptFixedCountResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return countKeptFixedOccurrencesFor(userId, input)
}
