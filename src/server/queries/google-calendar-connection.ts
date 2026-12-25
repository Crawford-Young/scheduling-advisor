import { hasCalendarScopes, hasImportScopes } from '@/lib/google-calendar-scopes'
import { getConnection } from '@/server/connections/store'

/** `reconnect_needed`: the account is on record with no grant that works. They are told. */
export type CalendarConnectionStatus = 'connected' | 'reconnect_needed' | 'not_connected'

export async function getCalendarConnection(userId: string): Promise<CalendarConnectionStatus> {
  const connection = await getConnection(userId, 'google')
  if (connection?.status === 'reconnect_needed') return 'reconnect_needed'
  return hasCalendarScopes(connection?.scopes) ? 'connected' : 'not_connected'
}

/** True when the person's Google grant can still be used and holds both import read scopes. */
export async function hasGoogleImportScopes(userId: string): Promise<boolean> {
  const connection = await getConnection(userId, 'google')
  return connection?.status === 'active' && hasImportScopes(connection.scopes)
}
