import { schedules } from '@trigger.dev/sdk/v3'
import { logger } from '@/lib/logger'
import { sweep } from '@/server/oauth/store'

// Daily: spent codes, dead tokens, long-revoked grants, unused DCR clients and
// audit rows past 90 days, in the store's one statement (design §3).
export const oauthSweepJob = schedules.task({
  id: 'oauth-sweep',
  cron: '30 3 * * *',
  run: async () => {
    const counts = await sweep()

    logger.info({ counts }, 'Swept expired OAuth rows')
  },
})
