import { and, eq, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { db } from '@/db'
import { googleEventLinks, googleImportCalendars } from '@/db/schema'
import type { CalendarProvider } from '@/lib/calendar-provider'
import { calendarOf } from '@/server/google-import/provider-sql'

// The statements that stop an import and keep its rows (cybond-specs#44), for a
// caller to run in its own `db.batch`: a disconnect, a deselect, and a connect
// that replaces the account. Plain server-only, never 'use server': each takes
// the caller's `userId` and is scoped by it.

/** The links a statement may touch: one calendar's, or those of one provider's every calendar. */
export type LinkScope = { readonly calendarId: string } | { readonly provider: CalendarProvider }

export function userLinks(userId: string, scope: LinkScope): SQL {
  return and(
    eq(googleEventLinks.userId, userId),
    'calendarId' in scope
      ? eq(googleEventLinks.calendarId, scope.calendarId)
      : calendarOf(scope.provider, googleEventLinks.calendarId),
  )!
}

/** `userId`'s calendars at `provider`. */
export function userCalendars(userId: string, provider: CalendarProvider): SQL {
  return and(
    eq(googleImportCalendars.userId, userId),
    calendarOf(provider, googleImportCalendars.calendarId),
  )!
}

/**
 * Detaches the active links of `scope` and lets a reselect expand fallback
 * masters afresh. `when` is a condition on all of it.
 */
export function detachAll(
  userId: string,
  now: Date,
  scope: LinkScope,
  when?: SQL,
): BatchItem<'pg'>[] {
  const links = and(userLinks(userId, scope), when)
  return [
    db
      .update(googleEventLinks)
      .set({ state: 'detached', updatedAt: now })
      .where(and(links, eq(googleEventLinks.state, 'active'))),
    db
      .update(googleEventLinks)
      .set({ expandedThrough: null, updatedAt: now })
      .where(and(links, eq(googleEventLinks.kind, 'fallback'))),
  ]
}

/** Deselects `userId`'s every calendar at `provider`, and frees its lease: a sync under way rolls back. */
export function deselectAll(
  userId: string,
  now: Date,
  provider: CalendarProvider,
  when?: SQL,
): BatchItem<'pg'> {
  return db
    .update(googleImportCalendars)
    .set({ selected: false, syncToken: null, syncLockedUntil: null, updatedAt: now })
    .where(and(userCalendars(userId, provider), when))
}
