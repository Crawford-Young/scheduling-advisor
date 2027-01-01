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
/** What every batch begins with. */
const PERSON_LOCK = 'select "id" from "users" where "users"."id" = $1 for no key update'
/** The series its links name, marked as imported while the links still name them. */
const markOf = (scope: string): string =>
  'update "event_series" set "was_imported" = $1 where ("event_series"."user_id" = $2' +
  ' and "event_series"."id" in (select "id" from "event_series" where ("event_series"."user_id" = $3' +
  ' and "event_series"."was_imported" = $4 and "event_series"."id" in (select "series_id"' +
  ` from "google_event_links" where (${scope}))) order by "event_series"."id" for no key update))`
/** Each statement's rows, as pg-proxy's arrays, in the order the statements are sent. */
const proxy = vi.hoisted(() => ({ calls: [] as Call[], rows: [] as unknown[][][] }))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    proxy.calls.push({ sql, params })
    return { rows: proxy.rows.shift() ?? [] }
  })
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    proxy.calls.push({ sql: BATCH, params: [] })
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

const read = vi.hoisted(() => ({ listGoogleCalendars: vi.fn() }))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

const restoreDeletedDays = vi.hoisted(() => vi.fn())
vi.mock('@/server/generation', () => ({ restoreDeletedDays }))

import { DESELECTED_ETAG } from '@/lib/google-import'
import {
  disconnectImport,
  hasSelectedImportCalendars,
  listImportCalendars,
  refreshImportCalendars,
  RESTORED_ETAG,
  restoreImport,
  setImportCalendarSelected,
} from '@/server/google-import/manage'

const USER = 'user-a'
const CAL = 'person@example.com'
const NOW = new Date('2027-01-05T12:00:00.000Z')

/** The batch's statements after its first, the person's lock. */
function batchStatements(): Call[] {
  const at = proxy.calls.findIndex((call) => call.sql === BATCH)
  expect(at).toBe(0)
  const [lock, ...rest] = proxy.calls.slice(at + 1)
  expect(lock).toEqual({ sql: PERSON_LOCK, params: [USER] })
  return rest
}

beforeEach(() => {
  proxy.calls.length = 0
  proxy.rows.length = 0
})

describe('disconnectImport', () => {
  it('keep: deselects every calendar, clears its token and lease, detaches, resets fallback expansion', async () => {
    await disconnectImport(USER, 'keep', NOW)
    const [mark, deselect, detach, reset, ...rest] = batchStatements()
    // Any state, and not `updated_at`: the series itself is as it was.
    expect(mark!.sql).toBe(
      markOf('"google_event_links"."user_id" = $5 and "google_event_links"."kind" = $6'),
    )
    expect(mark!.params).toEqual([true, USER, USER, false, USER, 'series'])
    expect(rest).toEqual([])
    // Freeing the lease makes an in-flight run end as lost-lease (review m1).
    expect(deselect!.sql).toMatch(
      /^update "google_import_calendars" set "selected" = \$1, "sync_token" = \$2, "sync_locked_until" = \$3, "updated_at" = \$4 where "google_import_calendars"\."user_id" = \$5$/,
    )
    expect(deselect!.params).toEqual([false, null, null, NOW.toISOString(), USER])
    expect(detach!.sql).toMatch(
      /^update "google_event_links" set "state" = \$1, "updated_at" = \$2 where \("google_event_links"\."user_id" = \$3 and "google_event_links"\."state" = \$4\)$/,
    )
    expect(detach!.params).toEqual(['detached', NOW.toISOString(), USER, 'active'])
    expect(reset!.sql).toMatch(
      /^update "google_event_links" set "expanded_through" = \$1, "updated_at" = \$2 where \("google_event_links"\."user_id" = \$3 and "google_event_links"\."kind" = \$4\)$/,
    )
    expect(reset!.params).toEqual([null, NOW.toISOString(), USER, 'fallback'])
    // A "keep" disconnect releases nothing (#377 PR3): only a deselect stamps the sentinel.
    for (const call of proxy.calls) {
      expect(call.sql).not.toContain('released_at')
      expect(call.params).not.toContain(DESELECTED_ETAG)
    }
  })

  it('remove: suppresses target-less links, deletes what the sync could, detaches checked-in occurrences, ends series, frees masters, detaches', async () => {
    await disconnectImport(USER, 'remove', NOW)
    const statements = batchStatements()
    expect(statements).toHaveLength(10)
    const [
      mark,
      deselect,
      suppress,
      deleteRows,
      detachCheckedIn,
      deleteLinks,
      endSeries,
      freeMasters,
      detach,
      reset,
    ] = statements
    // Before `freeMasters` deletes the links that name them.
    expect(mark!.sql).toContain('update "event_series" set "was_imported" = $1')
    expect(deselect!.sql).toContain('update "google_import_calendars" set "selected"')
    // A link already without a target is the person's own delete: it stays a suppression.
    expect(suppress!.sql).toMatch(
      /^update "google_event_links" set "state" = \$1, "suppression" = \$2, "updated_at" = \$3 where \(\("google_event_links"\."user_id" = \$4 and \("google_event_links"\."state" in \(\$5, \$6\) and not "google_event_links"\."etag" like \$7\)\) and "google_event_links"\."kind" <> \$8 and "google_event_links"\."event_id" is null and "google_event_links"\."series_id" is null\)$/,
    )
    // Marked the person's delete, so a later Restore brings it back (#406).
    expect(suppress!.params).toEqual([
      'suppressed',
      'deleted',
      NOW.toISOString(),
      USER,
      'active',
      'detached',
      'merged%',
      'fallback',
    ])
    // Only upcoming, pending, unfixed rows, never a fixed series' children.
    expect(deleteRows!.sql).toMatch(/^delete from "events" where \("events"\."user_id" = \$1 and /)
    expect(deleteRows!.sql).toContain('"events"."status" = $2')
    expect(deleteRows!.sql).toContain('"events"."fixed" = $3')
    expect(deleteRows!.sql).toContain('"events"."start_at" > $4')
    expect(deleteRows!.sql).toContain(
      '"events"."id" in (select "event_id" from "google_event_links" where ("google_event_links"."user_id" = $5 and ("google_event_links"."state" in ($6, $7) and not "google_event_links"."etag" like $8))',
    )
    expect(deleteRows!.sql).toContain(
      '"events"."series_id" in (select "series_id" from "google_event_links"',
    )
    expect(deleteRows!.sql).toContain(
      'not exists (select "id" from "event_series" where ("event_series"."id" = "events"."series_id" and "event_series"."user_id" = "events"."user_id" and "event_series"."fixed" = ',
    )
    expect(deleteRows!.params.slice(0, 4)).toEqual([USER, 'pending', false, NOW.toISOString()])
    // A row a check-in names is never deleted (#876, a lost check-in is worse than a duplicate).
    expect(deleteRows!.sql).toContain(
      'not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")',
    )
    // Such a row, a plain occurrence of a series "remove" ends, leaves that series
    // instead: the owner's, upcoming, pending, unfixed, named by no link.
    expect(detachCheckedIn!.sql).toMatch(
      /^update "events" set "series_id" = \$1, "updated_at" = \$2 where \("events"\."user_id" = \$3 and "events"\."status" = \$4 and "events"\."fixed" = \$5 and "events"\."start_at" > \$6 and "events"\."series_id" in \(select "series_id" from "google_event_links" where \(\("google_event_links"\."user_id" = \$7 and \("google_event_links"\."state" in \(\$8, \$9\) and not "google_event_links"\."etag" like \$10\)\) and "google_event_links"\."kind" = \$11\)\)/,
    )
    expect(detachCheckedIn!.sql).toContain(
      'exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")',
    )
    expect(detachCheckedIn!.sql).toContain(
      'not exists (select "id" from "google_event_links" where ("google_event_links"."user_id" = "events"."user_id" and "google_event_links"."event_id" = "events"."id"))',
    )
    expect(detachCheckedIn!.sql).toContain(
      'not exists (select "id" from "event_series" where ("event_series"."id" = "events"."series_id" and "event_series"."user_id" = "events"."user_id" and "event_series"."fixed" = ',
    )
    expect(detachCheckedIn!.params.slice(0, 11)).toEqual([
      null,
      NOW.toISOString(),
      USER,
      'pending',
      false,
      NOW.toISOString(),
      USER,
      'active',
      'detached',
      'merged%',
      'series',
    ])
    // The links whose rows that delete just cleared: none had lost its target before.
    expect(deleteLinks!.sql).toMatch(
      /^delete from "google_event_links" where \(\("google_event_links"\."user_id" = \$1 and \("google_event_links"\."state" in \(\$2, \$3\) and not "google_event_links"\."etag" like \$4\)\) and "google_event_links"\."kind" in \(\$5, \$6, \$7\) and "google_event_links"\."event_id" is null\)$/,
    )
    expect(deleteLinks!.params).toEqual([
      USER,
      'active',
      'detached',
      'merged%',
      'event',
      'override',
      'instance',
    ])
    expect(endSeries!.sql).toMatch(
      // The stamp moves on monotonically, as every series write's does (#473).
      /^update "event_series" set "until" = \$1, "updated_at" = greatest\(now\(\) at time zone 'utc', "event_series"\."updated_at" \+ interval '1 millisecond'\) where \("event_series"\."user_id" = \$2 and "event_series"\."fixed" = \$3 and \("event_series"\."until" is null or "event_series"\."until" > \$4\) and "event_series"\."id" in \(select "series_id" from "google_event_links"/,
    )
    expect(endSeries!.params.slice(0, 4)).toEqual([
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
      /^delete from "google_event_links" where \(\("google_event_links"\."user_id" = \$1 and \("google_event_links"\."state" in \(\$2, \$3\) and not "google_event_links"\."etag" like \$4\)\) and \("google_event_links"\."kind" = \$5 or \("google_event_links"\."kind" in \(\$6, \$7\) and "google_event_links"\."series_id" in \(select "id" from "event_series" where /,
    )
    expect(freeMasters!.sql).toContain(
      '("event_series"."user_id" = $8 and "event_series"."fixed" = $9 and "event_series"."until" = $10 and not exists (select "id" from "events" where ("events"."user_id" = "event_series"."user_id" and "events"."series_id" = "event_series"."id" and "events"."start_at" >= $11 and not exists (select "id" from "google_event_links" "kept_link" where ("kept_link"."user_id" = "events"."user_id" and "kept_link"."event_id" = "events"."id")))))',
    )
    expect(freeMasters!.params).toEqual([
      USER,
      'active',
      'detached',
      'merged%',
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
  it('first brings back the deleted days of its series, whatever their links say', async () => {
    proxy.rows.push([['series-a'], ['series-b'], ['series-b']])
    let before = -1
    restoreDeletedDays.mockImplementationOnce(() => (before = proxy.calls.length))
    await restoreImport(USER, CAL, NOW)
    expect(proxy.calls[0]!.params).toEqual([
      USER,
      CAL,
      'series',
      // A merged series makes no sessions: its list stays for Undo.
      USER,
      USER,
      USER,
      NOW.toISOString(),
    ])
    // Before the links go, which name the days Google itself moved.
    expect(proxy.calls[before]!.sql).toBe(BATCH)
    expect(restoreDeletedDays).toHaveBeenCalledExactlyOnceWith(
      USER,
      new Set(['series-a', 'series-b']),
      NOW,
    )
  })

  it("clears one calendar's deleted suppressions and target-less links, its token and fallback expansion", async () => {
    await restoreImport(USER, CAL, NOW)
    // The read of the series' links, held by the test above.
    proxy.calls.shift()
    const [clear, ownDays, reset, token, ...rest] = batchStatements()
    expect(rest).toEqual([])
    // A merged series keeps the deleted days it ran on itself, for Undo.
    expect(ownDays!.sql).toContain('"import_skips" = (select array_agg(')
    expect(ownDays!.params).toEqual(expect.arrayContaining([USER, CAL, NOW.toISOString()]))
    // Only what the person deleted comes back: a first-sync match, or a
    // suppression of no known kind, stays suppressed, so Restore never imports
    // a second copy of an event the person already has (#406).
    expect(clear!.sql).toMatch(
      /^delete from "google_event_links" where \(\("google_event_links"\."user_id" = \$1 and "google_event_links"\."calendar_id" = \$2\) and \(\("google_event_links"\."state" = \$3 and "google_event_links"\."suppression" = \$4\) or \(\("google_event_links"\."state" in \(\$5, \$6\) and not "google_event_links"\."etag" like \$7\) and "google_event_links"\."kind" <> \$8 and "google_event_links"\."event_id" is null and "google_event_links"\."series_id" is null\) or \("google_event_links"\."etag" like \$9 and "google_event_links"\."kind" in \(\$10, \$11, \$12\) and not exists \(select "id" from "google_event_links" "merged_master" where \(/,
    )
    expect(clear!.params).toEqual([
      USER,
      CAL,
      'suppressed',
      'deleted',
      'active',
      'detached',
      'merged%',
      'fallback',
      'merged%',
      'series',
      'override',
      'cancelled',
      USER,
      USER,
      USER,
      NOW.toISOString(),
    ])
    // What a merge took off the import comes back only once its master's merge no longer stands.
    expect(clear!.sql).toMatch(/where user_id = \$13 and merged_into_id is not null/)
    // The stored etag is reset too, so the next run re-expands an unchanged
    // fallback master and a restored instance returns on that first run.
    expect(reset!.sql).toMatch(
      /^update "google_event_links" set "etag" = \$1, "expanded_through" = \$2, "updated_at" = \$3 where \(\("google_event_links"\."user_id" = \$4 and "google_event_links"\."calendar_id" = \$5\) and "google_event_links"\."kind" = \$6 and "google_event_links"\."etag" <> \$7\)$/,
    )
    // Never equal to a listed master's: Google's etags are quoted, and a missing one reads ''.
    expect(RESTORED_ETAG).toMatch(/^[^"]+$/)
    // A deselected master's sentinel is kept (#377 PR3), so it still marks a released link.
    expect(reset!.params).toEqual([
      RESTORED_ETAG,
      null,
      NOW.toISOString(),
      USER,
      CAL,
      'fallback',
      DESELECTED_ETAG,
    ])
    // The lease is freed in the same batch: an in-flight sync's guard then
    // matches no row and rolls back (lost-lease) instead of storing its token.
    expect(token!.sql).toMatch(
      /^update "google_import_calendars" set "sync_token" = \$1, "sync_locked_until" = \$2, "updated_at" = \$3 where \("google_import_calendars"\."user_id" = \$4 and "google_import_calendars"\."calendar_id" = \$5\)$/,
    )
    expect(token!.params).toEqual([null, null, NOW.toISOString(), USER, CAL])
  })
})

describe('refreshImportCalendars', () => {
  it('upserts every listed calendar, pre-selecting the primary only, never changing a choice', async () => {
    read.listGoogleCalendars.mockResolvedValueOnce([
      { id: CAL, summary: 'Me', primary: true, accessRole: 'owner', timeZone: 'Europe/Paris' },
      { id: 'team@example.com', summary: 'Team', summaryOverride: 'My team', accessRole: 'writer' },
      { id: 'holidays@example.com', accessRole: 'reader' },
    ])

    expect(await refreshImportCalendars(USER, NOW)).toEqual({ calendars: 3, newlySelected: [] })

    expect(read.listGoogleCalendars).toHaveBeenCalledWith(USER)
    const [upsert, ...rest] = batchStatements()
    expect(rest).toEqual([])
    expect(upsert!.sql).toMatch(/^insert into "google_import_calendars" \(/)
    expect(upsert!.sql).toMatch(
      /on conflict \("user_id","calendar_id"\) do update set "summary" = excluded\.summary, "time_zone" = excluded\.time_zone, "access_role" = excluded\.access_role, "is_primary" = excluded\.is_primary, "background_color" = excluded\.background_color, "updated_at" = \$\d+ returning /,
    )
    // `selected` is set on insert only: a refresh never re-selects or drops a choice.
    expect(upsert!.sql.split('do update')[1]!.split(' returning ')[0]).not.toContain('"selected"')
    const params = upsert!.params
    expect(params).toEqual(expect.arrayContaining([USER, CAL, 'Me', 'Europe/Paris', 'owner', true]))
    expect(params).toContain('My team')
    expect(params).toContain('holidays@example.com')
  })

  it('pre-selects nothing but an owned or writable primary', async () => {
    read.listGoogleCalendars.mockResolvedValueOnce([
      { id: 'a@example.com', summary: 'A', primary: true, accessRole: 'reader' },
      { id: 'b@example.com', summary: 'B', accessRole: 'owner' },
    ])
    await refreshImportCalendars(USER, NOW)
    const selectedFlags = batchStatements()[0]!.params.filter((value) => typeof value === 'boolean')
    // [isPrimary, selected] per row: a reader primary and a non-primary owner stay unselected.
    expect(selectedFlags).toEqual([true, false, false, false])
  })

  it('skips an entry it cannot store: no id, the primary alias, an unknown role, a duplicate', async () => {
    read.listGoogleCalendars.mockResolvedValueOnce([
      { summary: 'No id', accessRole: 'owner' },
      { id: 'primary', summary: 'Alias', accessRole: 'owner' },
      { id: 'odd@example.com', summary: 'Odd', accessRole: 'none' },
      { id: 'x'.repeat(1025), summary: 'Long', accessRole: 'owner' },
      { id: CAL, accessRole: 'owner' },
      { id: CAL, accessRole: 'owner' },
    ])
    expect(await refreshImportCalendars(USER, NOW)).toEqual({ calendars: 1, newlySelected: [] })
    expect(batchStatements()[0]!.params).toEqual(expect.arrayContaining([CAL, 'Untitled calendar']))
  })

  it('returns the calendars this refresh inserted pre-selected, never one it only updated', async () => {
    const team = 'team@example.com'
    read.listGoogleCalendars.mockResolvedValue([
      { id: CAL, summary: 'Me', primary: true, accessRole: 'owner' },
      { id: team, summary: 'Team', accessRole: 'writer' },
    ])
    // [calendar_id, selected, inserted]: Postgres' xmax is 0 on a row the insert made.
    // The lock's rows come first.
    proxy.rows.push(
      [],
      [
        [CAL, true, true],
        [team, false, true],
      ],
    )
    expect(await refreshImportCalendars(USER, NOW)).toEqual({ calendars: 2, newlySelected: [CAL] })
    expect(batchStatements()[0]!.sql).toMatch(/ returning "calendar_id", "selected", xmax = 0$/)

    // A second refresh updates the same rows: nothing is newly selected.
    proxy.rows.push(
      [],
      [
        [CAL, true, false],
        [team, true, false],
      ],
    )
    expect(await refreshImportCalendars(USER, NOW)).toEqual({ calendars: 2, newlySelected: [] })
  })

  it("stores each calendar's colour as a #rrggbb hex, and null for anything else", async () => {
    read.listGoogleCalendars.mockResolvedValueOnce([
      { id: CAL, summary: 'Me', primary: true, accessRole: 'owner', backgroundColor: '#D50000' },
      { id: 'team@example.com', summary: 'Team', accessRole: 'writer', backgroundColor: '#f6bf26' },
      { id: 'odd@example.com', summary: 'Odd', accessRole: 'reader', backgroundColor: 'red' },
      { id: 'none@example.com', summary: 'None', accessRole: 'reader' },
    ])
    await refreshImportCalendars(USER, NOW)
    const [upsert] = batchStatements()
    const columns = upsert!.sql.match(/^insert into "google_import_calendars" \(([^)]*)\)/)![1]!
    const names = columns.split(', ').map((name) => name.replaceAll('"', ''))
    const at = names.indexOf('background_color')
    expect(at).toBeGreaterThan(-1)
    // One row per listed calendar, its values in column order (a default is sent as SQL).
    const values = upsert!.sql.split(' values ')[1]!.split(' on conflict ')[0]!
    const rows = values.slice(1, -1).split('), (')
    expect(rows).toHaveLength(4)
    const colours = rows.map((row) => {
      const cell = row.split(', ')[at]!
      return cell === 'default' ? 'default' : upsert!.params[Number(cell.slice(1)) - 1]
    })
    expect(colours).toEqual(['#d50000', '#f6bf26', null, null])
    // A refresh rewrites the colour, as it does the name: the calendar may have been recoloured.
    expect(upsert!.sql).toContain('"background_color" = excluded.background_color')
  })

  it('sends nothing when Google lists no calendar it can store', async () => {
    read.listGoogleCalendars.mockResolvedValueOnce([])
    expect(await refreshImportCalendars(USER, NOW)).toEqual({ calendars: 0, newlySelected: [] })
    expect(proxy.calls).toEqual([])
  })
})

describe('setImportCalendarSelected', () => {
  it("select: one batch that selects the owner's calendar, never a free/busy one, and unreleases only its unmoved sentinel links", async () => {
    await setImportCalendarSelected(USER, CAL, true, NOW)
    const [select, unrelease, ...rest] = batchStatements()
    expect(rest).toEqual([])
    expect(select!.sql).toMatch(
      /^update "google_import_calendars" set "selected" = \$1, "updated_at" = \$2 where \(\("google_import_calendars"\."user_id" = \$3 and "google_import_calendars"\."calendar_id" = \$4\) and "google_import_calendars"\."access_role" <> \$5\)$/,
    )
    expect(select!.params).toEqual([true, NOW.toISOString(), USER, CAL, 'freeBusyReader'])
    // The links stay detached with their sentinel, so they own again; only a
    // calendar the select above selected is unreleased (never a free/busy one).
    expect(unrelease!.sql).toBe(
      'update "google_event_links" set "released_at" = $1 where (("google_event_links"."user_id" = $2' +
        ' and "google_event_links"."calendar_id" = $3) and "google_event_links"."state" = $4' +
        ' and "google_event_links"."etag" = $5 and "google_event_links"."released_at" is not null' +
        ' and exists (select 1 from "google_import_calendars" where (("google_import_calendars"."user_id" = $6' +
        ' and "google_import_calendars"."calendar_id" = $7) and "google_import_calendars"."selected" = $8)))',
    )
    expect(unrelease!.params).toEqual([
      null,
      USER,
      CAL,
      'detached',
      DESELECTED_ETAG,
      USER,
      CAL,
      true,
    ])
  })

  it("deselect: one batch that stops this calendar's sync, frees its lease, releases its live uid links and detaches only its links", async () => {
    await setImportCalendarSelected(USER, CAL, false, NOW)
    const [mark, deselect, release, detach, reset, ...rest] = batchStatements()
    expect(mark!.sql).toBe(
      markOf(
        '"google_event_links"."user_id" = $5 and "google_event_links"."kind" = $6' +
          ' and "google_event_links"."calendar_id" = $7',
      ),
    )
    expect(mark!.params).toEqual([true, USER, USER, false, USER, 'series', CAL])
    expect(rest).toEqual([])
    expect(deselect!.sql).toMatch(
      /^update "google_import_calendars" set "selected" = \$1, "sync_token" = \$2, "sync_locked_until" = \$3, "updated_at" = \$4 where \("google_import_calendars"\."user_id" = \$5 and "google_import_calendars"\."calendar_id" = \$6\)$/,
    )
    expect(deselect!.params).toEqual([false, null, null, NOW.toISOString(), USER, CAL])
    // Only active links, and the sentinel links a reselect left unreleased
    // (#751), with an iCalUID that hold their row (or a fallback master) are
    // released, before the detach: a released, suppressed or already detached
    // link (one the sync detached has no sentinel), a null-uid one and a Cybond
    // delete keep their state.
    // Not `updated_at`: the link's stamp says when the sync last wrote it, so a
    // donor row the person edited reads as edited when it moves (#901).
    expect(release!.sql).toBe(
      'update "google_event_links" set "etag" = $1, "state" = $2, "released_at" = $3' +
        ' where (("google_event_links"."user_id" = $4 and "google_event_links"."calendar_id" = $5)' +
        ' and ("google_event_links"."state" = $6 or ("google_event_links"."state" = $7' +
        ' and "google_event_links"."etag" = $8 and "google_event_links"."released_at" is null))' +
        ' and "google_event_links"."ical_uid" is not null' +
        ' and ("google_event_links"."kind" = $9 or "google_event_links"."event_id" is not null' +
        ' or "google_event_links"."series_id" is not null))',
    )
    expect(release!.params).toEqual([
      DESELECTED_ETAG,
      'detached',
      NOW.toISOString(),
      USER,
      CAL,
      'active',
      'detached',
      DESELECTED_ETAG,
      'fallback',
    ])
    expect(detach!.sql).toMatch(
      /^update "google_event_links" set "state" = \$1, "updated_at" = \$2 where \(\("google_event_links"\."user_id" = \$3 and "google_event_links"\."calendar_id" = \$4\) and "google_event_links"\."state" = \$5\)$/,
    )
    expect(detach!.params).toEqual(['detached', NOW.toISOString(), USER, CAL, 'active'])
    expect(reset!.sql).toMatch(/"expanded_through" = \$1/)
    expect(reset!.params).toEqual([null, NOW.toISOString(), USER, CAL, 'fallback'])
  })

  it('the sentinel is outside the shape of every Google etag: quoted, or empty when missing', () => {
    expect(DESELECTED_ETAG).toMatch(/^[^"]+$/)
    for (const etag of ['"3181161784712000"', '""', '', `"${DESELECTED_ETAG}"`]) {
      expect(etag).not.toBe(DESELECTED_ETAG)
    }
    expect(DESELECTED_ETAG).not.toBe(RESTORED_ETAG)
  })
})

describe('listImportCalendars', () => {
  it("reads the owner's calendars only, primary first", async () => {
    expect(await listImportCalendars(USER)).toEqual([])
    const [list] = proxy.calls
    expect(list!.sql).toMatch(
      /from "google_import_calendars" where "google_import_calendars"\."user_id" = \$1 order by "google_import_calendars"\."is_primary" desc/,
    )
    expect(list!.params).toEqual([USER])
    expect(list!.sql).not.toContain('sync_token')
  })
})

// #407: a calendar can stay selected though Google is not connected (a
// disconnect whose import step failed, or a grant Google revoked): Settings
// reads this to offer reconnecting or stopping the import.
describe('hasSelectedImportCalendars', () => {
  it("asks only whether one of the owner's calendars is still selected", async () => {
    proxy.rows.push([[1]])
    expect(await hasSelectedImportCalendars(USER)).toBe(true)
    const [read] = proxy.calls
    expect(read!.sql).toBe(
      'select 1 from "google_import_calendars" where ("google_import_calendars"."user_id" = $1' +
        ' and "google_import_calendars"."selected" = $2) limit $3',
    )
    expect(read!.params).toEqual([USER, true, 1])
  })

  it('answers false when none is', async () => {
    expect(await hasSelectedImportCalendars(USER)).toBe(false)
  })
})
