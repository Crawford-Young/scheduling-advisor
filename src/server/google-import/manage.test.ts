// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Disconnect (keep or remove) and Restore (cybond-specs#44, #377), as the SQL
// that would reach Postgres: each is ONE batch, every statement scoped to the
// owner. pg-proxy has no batch, so the mock marks where it begins and sends its
// statements in order. What the rows end up as on a real Postgres is
// tests/integration/google-import-manage.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const BATCH = vi.hoisted(() => '-- batch')
const proxy = vi.hoisted(() => ({ calls: [] as Call[] }))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    proxy.calls.push({ sql, params })
    return { rows: [] }
  })
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    proxy.calls.push({ sql: BATCH, params: [] })
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { disconnectImport, RESTORED_ETAG, restoreImport } from '@/server/google-import/manage'

const USER = 'user-a'
const CAL = 'person@example.com'
const NOW = new Date('2027-01-05T12:00:00.000Z')

/** The statements after the batch marker. */
function batchStatements(): Call[] {
  const at = proxy.calls.findIndex((call) => call.sql === BATCH)
  expect(at).toBe(0)
  return proxy.calls.slice(at + 1)
}

beforeEach(() => {
  proxy.calls.length = 0
})

describe('disconnectImport', () => {
  it('keep: deselects every calendar, clears its token, detaches, resets fallback expansion', async () => {
    await disconnectImport(USER, 'keep', NOW)
    const [deselect, detach, reset, ...rest] = batchStatements()
    expect(rest).toEqual([])
    expect(deselect!.sql).toMatch(
      /^update "google_import_calendars" set "selected" = \$1, "sync_token" = \$2, "updated_at" = \$3 where "google_import_calendars"\."user_id" = \$4$/,
    )
    expect(deselect!.params).toEqual([false, null, NOW.toISOString(), USER])
    expect(detach!.sql).toMatch(
      /^update "google_event_links" set "state" = \$1, "updated_at" = \$2 where \("google_event_links"\."user_id" = \$3 and "google_event_links"\."state" = \$4\)$/,
    )
    expect(detach!.params).toEqual(['detached', NOW.toISOString(), USER, 'active'])
    expect(reset!.sql).toMatch(
      /^update "google_event_links" set "expanded_through" = \$1, "updated_at" = \$2 where \("google_event_links"\."user_id" = \$3 and "google_event_links"\."kind" = \$4\)$/,
    )
    expect(reset!.params).toEqual([null, NOW.toISOString(), USER, 'fallback'])
  })

  it('remove: suppresses target-less links, deletes what the sync could, ends series, frees masters, detaches', async () => {
    await disconnectImport(USER, 'remove', NOW)
    const statements = batchStatements()
    expect(statements).toHaveLength(8)
    const [deselect, suppress, deleteRows, deleteLinks, endSeries, freeMasters, detach, reset] =
      statements
    expect(deselect!.sql).toContain('update "google_import_calendars" set "selected"')
    // A link already without a target is the person's own delete: it stays a suppression.
    expect(suppress!.sql).toMatch(
      /^update "google_event_links" set "state" = \$1, "updated_at" = \$2 where \(\("google_event_links"\."user_id" = \$3 and "google_event_links"\."state" in \(\$4, \$5\)\) and "google_event_links"\."kind" <> \$6 and "google_event_links"\."event_id" is null and "google_event_links"\."series_id" is null\)$/,
    )
    expect(suppress!.params).toEqual([
      'suppressed',
      NOW.toISOString(),
      USER,
      'active',
      'detached',
      'fallback',
    ])
    // Only upcoming, pending, unfixed rows, never a fixed series' children.
    expect(deleteRows!.sql).toMatch(/^delete from "events" where \("events"\."user_id" = \$1 and /)
    expect(deleteRows!.sql).toContain('"events"."status" = $2')
    expect(deleteRows!.sql).toContain('"events"."fixed" = $3')
    expect(deleteRows!.sql).toContain('"events"."start_at" > $4')
    expect(deleteRows!.sql).toContain(
      '"events"."id" in (select "event_id" from "google_event_links" where ("google_event_links"."user_id" = $5 and "google_event_links"."state" in ($6, $7))',
    )
    expect(deleteRows!.sql).toContain(
      '"events"."series_id" in (select "series_id" from "google_event_links"',
    )
    expect(deleteRows!.sql).toContain(
      'not exists (select "id" from "event_series" where ("event_series"."id" = "events"."series_id" and "event_series"."user_id" = "events"."user_id" and "event_series"."fixed" = ',
    )
    expect(deleteRows!.params.slice(0, 4)).toEqual([USER, 'pending', false, NOW.toISOString()])
    // The links whose rows that delete just cleared: none had lost its target before.
    expect(deleteLinks!.sql).toMatch(
      /^delete from "google_event_links" where \(\("google_event_links"\."user_id" = \$1 and "google_event_links"\."state" in \(\$2, \$3\)\) and "google_event_links"\."kind" in \(\$4, \$5, \$6\) and "google_event_links"\."event_id" is null\)$/,
    )
    expect(deleteLinks!.params).toEqual([
      USER,
      'active',
      'detached',
      'event',
      'override',
      'instance',
    ])
    expect(endSeries!.sql).toMatch(
      /^update "event_series" set "until" = \$1, "updated_at" = \$2 where \("event_series"\."user_id" = \$3 and "event_series"\."fixed" = \$4 and \("event_series"\."until" is null or "event_series"\."until" > \$5\) and "event_series"\."id" in \(select "series_id" from "google_event_links"/,
    )
    expect(endSeries!.params.slice(0, 5)).toEqual([
      NOW.toISOString(),
      NOW.toISOString(),
      USER,
      false,
      NOW.toISOString(),
    ])
    // The masters a reselect must import afresh: every fallback master, and the
    // master and cancelled slots of each series this batch just ended, unless
    // an upcoming row of that series is kept with no link of its own (a new
    // series would generate a second row beside it). Suppressions stay.
    expect(freeMasters!.sql).toMatch(
      /^delete from "google_event_links" where \(\("google_event_links"\."user_id" = \$1 and "google_event_links"\."state" in \(\$2, \$3\)\) and \("google_event_links"\."kind" = \$4 or \("google_event_links"\."kind" in \(\$5, \$6\) and "google_event_links"\."series_id" in \(select "id" from "event_series" where /,
    )
    expect(freeMasters!.sql).toContain(
      '("event_series"."user_id" = $7 and "event_series"."fixed" = $8 and "event_series"."until" = $9 and not exists (select "id" from "events" where ("events"."user_id" = "event_series"."user_id" and "events"."series_id" = "event_series"."id" and "events"."start_at" >= $10 and not exists (select "id" from "google_event_links" "kept_link" where ("kept_link"."user_id" = "events"."user_id" and "kept_link"."event_id" = "events"."id")))))',
    )
    expect(freeMasters!.params).toEqual([
      USER,
      'active',
      'detached',
      'fallback',
      'series',
      'cancelled',
      USER,
      false,
      NOW.toISOString(),
      NOW.toISOString(),
    ])
    expect(detach!.sql).toContain('update "google_event_links" set "state" = $1')
    expect(detach!.params).toEqual(['detached', NOW.toISOString(), USER, 'active'])
    expect(reset!.sql).toContain('set "expanded_through" = $1')
  })
})

describe('restoreImport', () => {
  it("clears one calendar's suppressions and target-less links, its token and fallback expansion", async () => {
    await restoreImport(USER, CAL, NOW)
    const [clear, reset, token, ...rest] = batchStatements()
    expect(rest).toEqual([])
    expect(clear!.sql).toMatch(
      /^delete from "google_event_links" where \(\("google_event_links"\."user_id" = \$1 and "google_event_links"\."calendar_id" = \$2\) and \("google_event_links"\."state" = \$3 or \("google_event_links"\."kind" <> \$4 and "google_event_links"\."event_id" is null and "google_event_links"\."series_id" is null\)\)\)$/,
    )
    expect(clear!.params).toEqual([USER, CAL, 'suppressed', 'fallback'])
    // The stored etag is reset too, so the next run re-expands an unchanged
    // fallback master and a restored instance returns on that first run.
    expect(reset!.sql).toMatch(
      /^update "google_event_links" set "etag" = \$1, "expanded_through" = \$2, "updated_at" = \$3 where \(\("google_event_links"\."user_id" = \$4 and "google_event_links"\."calendar_id" = \$5\) and "google_event_links"\."kind" = \$6\)$/,
    )
    // Never equal to a listed master's: Google's etags are quoted, and a missing one reads ''.
    expect(RESTORED_ETAG).toMatch(/^[^"]+$/)
    expect(reset!.params).toEqual([RESTORED_ETAG, null, NOW.toISOString(), USER, CAL, 'fallback'])
    // The lease is freed in the same batch: an in-flight sync's guard then
    // matches no row and rolls back (lost-lease) instead of storing its token.
    expect(token!.sql).toMatch(
      /^update "google_import_calendars" set "sync_token" = \$1, "sync_locked_until" = \$2, "updated_at" = \$3 where \("google_import_calendars"\."user_id" = \$4 and "google_import_calendars"\."calendar_id" = \$5\)$/,
    )
    expect(token!.params).toEqual([null, null, NOW.toISOString(), USER, CAL])
  })
})
