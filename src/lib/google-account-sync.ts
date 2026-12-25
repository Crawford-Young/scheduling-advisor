import { and, eq } from 'drizzle-orm'
import type { Account } from 'next-auth'
import { db } from '@/db'
import { accounts } from '@/db/schema'
import { encryptToken } from '@/lib/token-crypto'
import { hasCalendarScopes, mergeScopes } from '@/lib/google-calendar-scopes'
import { endStoredGrant } from '@/server/connections/google-revoke'
import { run, takeSignInCalendar } from '@/server/connections/store'

export function encryptAccountTokenFields<
  T extends { access_token?: string | null; refresh_token?: string | null },
>(fields: T): T {
  return {
    ...fields,
    ...(fields.access_token ? { access_token: encryptToken(fields.access_token) } : {}),
    ...(fields.refresh_token ? { refresh_token: encryptToken(fields.refresh_token) } : {}),
  }
}

/**
 * Keeps the stored sign-in current. The row also holds the grant of a calendar
 * connected by signing in with more scopes (cybond-specs#63, the way while
 * `GOOGLE_OWN_CONNECT` is off): a plain sign-in leaves that alone, because its
 * tokens cannot reach the calendar, and a sign-in that granted the calendar
 * becomes the one in use.
 */
export async function syncGoogleAccount(account: Account): Promise<void> {
  const existing = await run(
    db.query.accounts.findFirst({
      where: and(
        eq(accounts.provider, account.provider),
        eq(accounts.providerAccountId, account.providerAccountId),
      ),
    }),
  )
  if (!existing) return
  const grantsCalendar = hasCalendarScopes(account.scope)
  if (hasCalendarScopes(existing.scope) && !grantsCalendar) return

  const updates: Partial<typeof accounts.$inferInsert> = {
    scope: mergeScopes(existing.scope, account.scope),
  }
  if (account.access_token) updates.access_token = encryptToken(account.access_token)
  if (account.refresh_token) updates.refresh_token = encryptToken(account.refresh_token)
  if (account.expires_at) updates.expires_at = account.expires_at

  if (grantsCalendar && account.refresh_token) {
    const dropped = await takeSignInCalendar(existing.userId, account.providerAccountId, updates)
    if (dropped) await endStoredGrant(existing.userId, dropped)
    return
  }

  // Through `run`: a failed write must not leave here with the tokens it sent.
  await run(
    db
      .update(accounts)
      .set(updates)
      .where(
        and(
          eq(accounts.provider, account.provider),
          eq(accounts.providerAccountId, account.providerAccountId),
        ),
      ),
  )
}
