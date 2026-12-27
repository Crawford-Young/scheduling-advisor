import { auth } from '@/auth'
import { undoableMergesFor } from '@/server/core/series-merge'

// The Events page's read of the merges it can still offer to undo
// (cybond-specs#57). A plain server module: the id comes from the session
// here, never from the caller, and the core read is owner-bound to it.

/**
 * The named series of the session user whose merge can still be undone, each to
 * its merge id. Those a later change closed are added to `closedByChange`.
 */
export async function getUndoableMerges(
  seriesIds: readonly string[],
  closedByChange: Set<string>,
): Promise<Map<string, string>> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return new Map()
  return undoableMergesFor(userId, seriesIds, closedByChange)
}
