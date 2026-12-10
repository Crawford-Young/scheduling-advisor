import { schedules } from '@trigger.dev/sdk/v3'
import { logger } from '@/lib/logger'
import { syncDueCalendars } from '@/server/google-import/runs'

// Hourly (SYNC_INTERVAL_MINUTES, owner ruling, cybond-specs#44): one bounded,
// sequential round over the stalest selected calendars. Off the hour so it
// does not land with the other jobs. The log holds the tally only, never a
// calendar id (the primary calendar's is the person's address).
export const googleImportSyncJob = schedules.task({
  id: 'google-import-sync',
  cron: '20 * * * *',
  run: async () => {
    const tally = await syncDueCalendars()

    logger.info({ tally }, 'Synced Google calendars')
  },
})
