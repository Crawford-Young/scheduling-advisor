import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Migration 0058's backfill (#406): a suppressed link stored before it carries
// no suppression kind, so the migration gives each one the kind its own
// columns prove. A link Google's delete released, and a series, instance or
// cancelled-slot link (no first-sync match writes those), is the person's or
// Google's delete: `deleted`, which Restore brings back. Every other one (an
// unreleased one-off, override or fallback link) may be a first-sync match the
// person's own event stands for, so it is `match`, and Restore never imports a
// second copy of it. Links in any other state keep NULL. The schema is taken
// back to before 0058 here (its CHECK and column dropped), the legacy rows are
// written as the old code wrote them, and the migration's own statements are
// then sent as the neon-http migrator sends them.

vi.mock('server-only', () => ({}))

import { asc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { restoreImport } from '@/server/google-import/manage'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0058_google_event_links_suppression')

const OWNER = '40600000-0000-4000-8000-000000000406'
const CALENDAR = 'suppression-backfill@example.test'
const RELEASED = '2026-12-01T09:00:00Z'
const SLOT = '2027-01-11T09:00:00Z'
const NOW = new Date('2026-12-21T12:00:00Z')

/** A legacy link, as the code before 0058 stored it: no suppression column. */
function legacy(
  googleEventId: string,
  kind: string,
  state: string,
  { child = false, releasedAt = null }: { child?: boolean; releasedAt?: string | null } = {},
) {
  const master = child ? 'master0001' : null
  const slot = child ? SLOT : null
  return sql`(${OWNER}, ${CALENDAR}, ${googleEventId}, ${kind}, ${state}, '"1"', ${master}, ${slot}, ${releasedAt})`
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'suppression-backfill@example.test' })
  await db
    .insert(googleImportCalendars)
    .values({ userId: OWNER, calendarId: CALENDAR, summary: 'Me', accessRole: 'owner' })
  // Back to before 0058: the CHECK and the column are gone.
  await db.execute(
    sql.raw(
      'ALTER TABLE "google_event_links" DROP CONSTRAINT "google_event_links_suppression_valid"',
    ),
  )
  await db.execute(sql.raw('ALTER TABLE "google_event_links" DROP COLUMN "suppression"'))
  const rows = [
    // Ambiguous: a first-sync match, or the person's delete of an imported row.
    legacy('matched', 'event', 'suppressed'),
    legacy('held-slot', 'override', 'suppressed', { child: true }),
    legacy('fallback', 'fallback', 'suppressed'),
    // Provably a delete: released by Google's, or of a kind no match writes.
    legacy('google-deleted', 'event', 'suppressed', { releasedAt: RELEASED }),
    legacy('google-override', 'override', 'suppressed', { child: true, releasedAt: RELEASED }),
    legacy('gone-series', 'series', 'suppressed'),
    legacy('gone-instance', 'instance', 'suppressed', { child: true }),
    legacy('gone-slot', 'cancelled', 'suppressed', { child: true, releasedAt: RELEASED }),
    // Not suppressed: no kind.
    legacy('live', 'event', 'active'),
    legacy('kept', 'event', 'detached', { releasedAt: RELEASED }),
  ]
  await db.execute(sql`
    INSERT INTO "google_event_links" ("user_id", "calendar_id", "google_event_id", "kind",
      "state", "etag", "recurring_event_id", "original_start_at", "released_at")
    VALUES ${sql.join(rows, sql`, `)}
  `)
  await runStatements(STATEMENTS)
})

afterAll(async () => {
  await db.delete(users).where(eq(users.id, OWNER))
})

it('marks the provable deletes deleted, every ambiguous suppression match, and no other link', async () => {
  const rows = await db
    .select({ id: googleEventLinks.googleEventId, suppression: googleEventLinks.suppression })
    .from(googleEventLinks)
    .where(eq(googleEventLinks.userId, OWNER))
    .orderBy(asc(googleEventLinks.googleEventId))
  expect(rows).toEqual([
    { id: 'fallback', suppression: 'match' },
    { id: 'gone-instance', suppression: 'deleted' },
    { id: 'gone-series', suppression: 'deleted' },
    { id: 'gone-slot', suppression: 'deleted' },
    { id: 'google-deleted', suppression: 'deleted' },
    { id: 'google-override', suppression: 'deleted' },
    { id: 'held-slot', suppression: 'match' },
    { id: 'kept', suppression: null },
    { id: 'live', suppression: null },
    { id: 'matched', suppression: 'match' },
  ])
})

it('Restore after the backfill keeps every link it marked match', async () => {
  await restoreImport(OWNER, CALENDAR, NOW)
  const left = await db
    .select({ id: googleEventLinks.googleEventId })
    .from(googleEventLinks)
    .where(eq(googleEventLinks.userId, OWNER))
    .orderBy(asc(googleEventLinks.googleEventId))
  // The target-less active and detached links are deletes the sync had not marked yet: they go too.
  expect(left.map((row) => row.id)).toEqual(['fallback', 'held-slot', 'matched'])
})
