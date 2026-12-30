import 'server-only'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/report-error'
import { sweepKeptGrants } from '@/server/cron/kept-grants'
import { sweep, type SweepCounts } from '@/server/oauth/store'

export interface DailySweepCounts extends SweepCounts {
  /** Deals kept of deleted accounts (docs/agents/promotions.md). */
  readonly keptGrants: number
}

/** Logs a sweep's counts as soon as it is done, whatever the other one does. */
async function logged<T extends object>(run: Promise<T>): Promise<T> {
  const counts = await run
  logger.info({ counts }, 'Swept expired rows')
  return counts
}

// Daily (vercel.json `crons`, /api/cron/oauth-sweep): spent codes, dead tokens,
// long-revoked grants, unused DCR clients and audit rows past 90 days, in the
// store's one statement (design §3); beside it the deals kept of accounts
// deleted over 12 months ago. Neither sweep waits on the other, and either
// failing rejects, so the route reports it and answers 500. A plain server-only
// module.
export async function runOAuthSweep(): Promise<DailySweepCounts> {
  const [swept, kept] = await Promise.allSettled([
    logged(sweep()),
    logged(sweepKeptGrants().then((keptGrants) => ({ keptGrants }))),
  ])
  if (swept.status === 'rejected') {
    // The route reports the one error thrown, so the other is reported here.
    if (kept.status === 'rejected') reportError(kept.reason)
    throw swept.reason
  }
  if (kept.status === 'rejected') throw kept.reason
  return { ...swept.value, ...kept.value }
}
