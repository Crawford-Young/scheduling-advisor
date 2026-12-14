import 'server-only'
import { logger } from '@/lib/logger'
import { sweep, type SweepCounts } from '@/server/oauth/store'

// Daily (.github/workflows/cron.yml, /api/cron/oauth-sweep): spent codes, dead tokens,
// long-revoked grants, unused DCR clients and audit rows past 90 days, in the
// store's one statement (design §3). A plain server-only module.
export async function runOAuthSweep(): Promise<SweepCounts> {
  const counts = await sweep()

  logger.info({ counts }, 'Swept expired OAuth rows')
  return counts
}
