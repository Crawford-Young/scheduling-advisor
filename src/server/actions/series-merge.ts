'use server'

import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  undoSeriesMergeFor,
  type SeriesMergePreviewResult,
  type SeriesMergeResult,
  type SeriesMergeUndoResult,
} from '@/server/core/series-merge'
import { sessionUserId } from '@/server/session-user'

// Thin wrappers over the merge core (cybond-specs#57). Every export is a
// client-callable POST endpoint, so identity comes from the session alone.

export async function previewSeriesMerge(input: unknown): Promise<SeriesMergePreviewResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return previewSeriesMergeFor(userId, input)
}

export async function mergeSeries(input: unknown): Promise<SeriesMergeResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return mergeSeriesFor(userId, input)
}

export async function undoSeriesMerge(input: unknown): Promise<SeriesMergeUndoResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return undoSeriesMergeFor(userId, input)
}
