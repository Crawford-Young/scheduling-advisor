import { and, eq, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { db } from '@/db'
import { googleEventLinks, googleImportCalendars } from '@/db/schema'

// The statements that stop an import and keep its rows (cybond-specs#44), for a
// caller to run in its own `db.batch`: a disconnect, a deselect, and a connect
// that replaces the account. Plain server-only, never 'use server': each takes
// the caller's `userId` and is scoped by it.

interface DetachScope {
  readonly calendarId?: string
  readonly when?: SQL
}

/**
 * Detaches the active links and lets a reselect expand fallback masters afresh,
 * in every calendar, or in `calendarId` alone. `when` is a condition on all of it.
 */
export function detachAll(
  userId: string,
  now: Date,
  { calendarId, when }: DetachScope = {},
): BatchItem<'pg'>[] {
  const links = and(
    eq(googleEventLinks.userId, userId),
    calendarId === undefined ? undefined : eq(googleEventLinks.calendarId, calendarId),
    when,
  )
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

/** Deselects every calendar of `userId`, and frees its lease: a sync under way rolls back. */
export function deselectAll(userId: string, now: Date, when?: SQL): BatchItem<'pg'> {
  return db
    .update(googleImportCalendars)
    .set({ selected: false, syncToken: null, syncLockedUntil: null, updatedAt: now })
    .where(and(eq(googleImportCalendars.userId, userId), when))
}
