import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { accounts } from '@/db/schema'
import { hasCalendarScopes, hasImportScopes } from '@/lib/google-calendar-scopes'

export type CalendarConnectionStatus = 'connected' | 'not_connected'

interface GoogleAccountGrant {
  readonly refresh_token: string | null
  readonly scope: string | null
}

async function googleAccount(userId: string): Promise<GoogleAccountGrant | undefined> {
  return db.query.accounts.findFirst({
    where: and(eq(accounts.userId, userId), eq(accounts.provider, 'google')),
  })
}

export async function getCalendarConnection(userId: string): Promise<CalendarConnectionStatus> {
  const account = await googleAccount(userId)
  if (account?.refresh_token && hasCalendarScopes(account.scope)) return 'connected'
  return 'not_connected'
}

/** True when the person's Google grant can still be used and holds both import read scopes. */
export async function hasGoogleImportScopes(userId: string): Promise<boolean> {
  const account = await googleAccount(userId)
  return Boolean(account?.refresh_token) && hasImportScopes(account?.scope)
}
