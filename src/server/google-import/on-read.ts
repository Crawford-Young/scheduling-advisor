// The on-read Google sync's scheduling (cybond-specs#44, owner ruling: no
// scheduler). Plain server-only, never 'use server' and never client-reachable:
// it takes the caller's `userId`, which every caller takes from the identity
// it already verified, never from input.
import { after } from 'next/server'
import { googleErrorFields } from '@/lib/google-error'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'

/**
 * Runs `syncIfStale(userId)` after the response is sent, so a read serves the
 * stored rows and never waits on Google. Never awaited and never throws: where
 * `after()` cannot run (no request scope) the read goes on without a sync. The
 * sync is loaded only when the task runs, so a reader (Cy's chat route) never
 * loads the Google client, or the env it checks, just to schedule it.
 * `holdForMs` is the reader's route lifetime (its `maxDuration`), which `after()`
 * lives within; with none, the round holds for `SYNC_ON_READ_HOLD_MS` (#407).
 */
export function syncAfterRead(userId: string, holdForMs?: number): void {
  try {
    after(async () => {
      const { syncIfStale } = await import('@/server/google-import/runs')
      return syncIfStale(userId, undefined, holdForMs)
    })
  } catch (err) {
    logger.warn(
      { userId, errorName: errorName(unwrapQueryError(err)), ...googleErrorFields(err) },
      'Could not schedule the Google sync',
    )
  }
}
