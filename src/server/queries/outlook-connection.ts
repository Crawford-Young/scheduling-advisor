import { getConnection } from '@/server/connections/store'
import { outlookCredentials } from '@/server/outlook/config'
import type { CalendarConnectionStatus } from './google-calendar-connection'

/** The person's Outlook calendar, or null while Outlook is off: nothing then offers or names it. */
export async function getOutlookConnection(
  userId: string,
): Promise<CalendarConnectionStatus | null> {
  if (outlookCredentials() === null) return null
  const connection = await getConnection(userId, 'outlook')
  if (connection === null) return 'not_connected'
  return connection.status === 'active' ? 'connected' : 'reconnect_needed'
}
