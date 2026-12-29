import 'server-only'
import { logger } from '@/lib/logger'
import { sweepKeptGrants } from '@/server/cron/kept-grants'
import { sweep, type SweepCounts } from '@/server/oauth/store'

export interface DailySweepCounts extends SweepCounts {
  /** Deals kept of deleted accounts (docs/agents/promotions.md). */
  readonly keptGrants: number
}

// Daily (vercel.json `crons`, /api/cron/oauth-sweep): spent codes, dead tokens,
// long-revoked grants, unused DCR clients and audit rows past 90 days, in the
// store's one statement (design §3); then the deals kept of accounts deleted
// over 12 months ago. A plain server-only module.
export async function runOAuthSweep(): Promise<DailySweepCounts> {
  const swept = await sweep()
  const counts = { ...swept, keptGrants: await sweepKeptGrants() }

  logger.info({ counts }, 'Swept expired rows')
  return counts
}
