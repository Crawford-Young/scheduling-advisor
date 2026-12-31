// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// scheduling-advisor#444: which of the person's own rows the import still
// writes, for the "a Google change overwrites your edit" note. The read goes
// through a real drizzle query builder on the pg-proxy driver, as runs.test.ts
// does, so these tests hold the SQL as sent: ids only, owner-bound joins, only
// pending upcoming events (#452), and an event followed only through an active
// link whose master, if it has one, is live (#450).

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({ calls: [] as Call[], rows: [] as unknown[][] }))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      proxy.calls.push({ sql, params })
      return { rows: proxy.rows }
    }),
  }
})

import {
  googleLinkedSeries,
  importedColors,
  importedRowIds,
  importedTargets,
  importedSeriesAmong,
  isImportedSeries,
} from '@/server/google-import/links'

const USER = 'user-a'
const EVENT = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a01'
const OVERRIDE = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a02'
const SERIES = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a03'
const FIXED_SERIES = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a04'
const KEPT_OVERRIDE = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a05'
const ORPHAN_OVERRIDE = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a06'
const NOW = new Date('2027-01-05T12:00:00.000Z')
/** What a followed event's row must satisfy, as drizzle writes it. */
const FOLLOWED =
  '("google_event_links"."state" = $1 and ("google_event_links"."recurring_event_id" is null or "master_links"."id" is not null))'

/** The text between `select` and `from`: every column the statement returns. */
function selected(sql: string): string {
  return sql.slice(0, sql.indexOf(' from '))
}

beforeEach(() => {
  proxy.calls.length = 0
  proxy.rows = []
})

describe('importedTargets', () => {
  it("reads one person's links in one statement", async () => {
    await importedTargets(USER, NOW)
    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.sql).toContain('from "google_event_links"')
    expect(proxy.calls[0]!.sql).toContain('"google_event_links"."user_id" = $')
    expect(proxy.calls[0]!.params).toContain(USER)
  })

  it('marks a row only through an active link, never a detached or suppressed one', async () => {
    await importedTargets(USER, NOW)
    const [read] = proxy.calls
    expect(read!.sql).toContain('"google_event_links"."state" = $')
    expect(read!.params).toContain('active')
    expect(read!.params).not.toContain('detached')
    expect(read!.params).not.toContain('suppressed')
  })

  it('joins each target on its id AND the owner, so a link never surfaces another person’s row', async () => {
    await importedTargets(USER, NOW)
    const { sql } = proxy.calls[0]!
    expect(sql).toContain('"events"."id" = "google_event_links"."event_id"')
    expect(sql).toContain('"events"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"event_series"."id" = "google_event_links"."series_id"')
    expect(sql).toContain('"event_series"."user_id" = "google_event_links"."user_id"')
  })

  it('joins only pending events that start strictly after now (#452)', async () => {
    await importedTargets(USER, NOW)
    const [read] = proxy.calls
    expect(read!.sql).toMatch(
      /left join "events" on \("events"\."id" = "google_event_links"\."event_id" and "events"\."user_id" = "google_event_links"\."user_id" and "events"\."status" = \$\d+ and "events"\."start_at" > \$\d+\)/,
    )
    expect(read!.params).toContain('pending')
    expect(read!.params).toContain(NOW.toISOString())
  })

  it('takes a series only from its active master link, never a cancelled slot’s', async () => {
    await importedTargets(USER, NOW)
    const [read] = proxy.calls
    expect(read!.sql).toMatch(
      /left join "event_series" on \(.*"google_event_links"\."kind" = \$\d+ and "google_event_links"\."state" = \$\d+\)/,
    )
    expect(read!.params).toContain('series')
    expect(read!.params).not.toContain('cancelled')
  })

  it('finds a child’s master link in the same calendar of the same person, and only a live one (#450)', async () => {
    await importedTargets(USER, NOW)
    const { sql, params } = proxy.calls[0]!
    expect(sql).toContain('left join "google_event_links" "master_links" on ')
    expect(sql).toContain('"master_links"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"master_links"."calendar_id" = "google_event_links"."calendar_id"')
    expect(sql).toContain(
      '"master_links"."google_event_id" = "google_event_links"."recurring_event_id"',
    )
    // The sync's own rule (plan.ts, applyChild): an active fallback master, or
    // an active series master that still has its series.
    expect(sql).toMatch(
      /"master_links"\."state" = \$\d+ and \("master_links"\."kind" = \$\d+ or \("master_links"\."kind" = \$\d+ and "master_links"\."series_id" is not null\)\)/,
    )
    expect(params).toContain('fallback')
  })

  it('leaves out a link with no row of the person behind it (a cancelled slot, a fallback master)', async () => {
    await importedTargets(USER, NOW)
    expect(proxy.calls[0]!.sql).toContain(
      '("events"."id" is not null or "event_series"."id" is not null)',
    )
  })

  it('returns the person’s own ids, one boolean and a series’ fixed: no link column', async () => {
    await importedTargets(USER, NOW)
    const columns = selected(proxy.calls[0]!.sql)
    expect(columns).toBe(
      `select "events"."id", ${FOLLOWED}, "event_series"."id", "event_series"."fixed"`,
    )
    expect(proxy.calls[0]!.params[0]).toBe('active')
    expect(columns).not.toMatch(/google_event_id|calendar_id|etag|exdates/)
  })

  it('folds the rows into the followed events, the kept ones, the imported series and the unfixed ones', async () => {
    proxy.rows = [
      [EVENT, true, null, null],
      [OVERRIDE, true, null, null],
      [KEPT_OVERRIDE, false, null, null],
      [ORPHAN_OVERRIDE, false, null, null],
      [null, true, SERIES, false],
      [null, true, FIXED_SERIES, true],
    ]
    const targets = await importedTargets(USER, NOW)
    expect(targets.eventIds).toEqual(new Set([EVENT, OVERRIDE]))
    expect(targets.keptEventIds).toEqual(new Set([KEPT_OVERRIDE, ORPHAN_OVERRIDE]))
    expect(targets.seriesIds).toEqual(new Set([SERIES, FIXED_SERIES]))
    expect(targets.unfixedSeriesIds).toEqual(new Set([SERIES]))
  })

  it('answers empty sets for a person with no import', async () => {
    const targets = await importedTargets(USER, NOW)
    expect(targets).toEqual({
      eventIds: new Set(),
      keptEventIds: new Set(),
      seriesIds: new Set(),
      unfixedSeriesIds: new Set(),
    })
  })
})

// #674 part C: the Google calendar colour of the person's own imported rows,
// for their own calendar page and phone app only.
describe('importedColors', () => {
  it("reads one person's links in one statement", async () => {
    await importedColors(USER)
    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.sql).toContain('from "google_event_links"')
    expect(proxy.calls[0]!.sql).toContain('"google_event_links"."user_id" = $')
    expect(proxy.calls[0]!.params).toContain(USER)
  })

  it("takes the colour from the link's own calendar row of the same person, only when set", async () => {
    await importedColors(USER)
    expect(proxy.calls[0]!.sql).toContain(
      'inner join "google_import_calendars" on ("google_import_calendars"."user_id" = "google_event_links"."user_id" and "google_import_calendars"."calendar_id" = "google_event_links"."calendar_id" and "google_import_calendars"."background_color" is not null)',
    )
  })

  it('joins each target on its id AND the owner, so a link never surfaces another person’s row', async () => {
    await importedColors(USER)
    const { sql } = proxy.calls[0]!
    expect(sql).toContain(
      'left join "events" on ("events"."id" = "google_event_links"."event_id" and "events"."user_id" = "google_event_links"."user_id")',
    )
    expect(sql).toMatch(
      /left join "event_series" on \("event_series"\."id" = "google_event_links"\."series_id" and "event_series"\."user_id" = "google_event_links"\."user_id" and "google_event_links"\."kind" = \$\d+\)/,
    )
    expect(proxy.calls[0]!.params).toContain('series')
  })

  it('colours a kept event too: no link state, status or time narrows it', async () => {
    await importedColors(USER)
    const { sql, params } = proxy.calls[0]!
    expect(sql).not.toContain('"state"')
    expect(sql).not.toContain('"status"')
    expect(sql).not.toContain('"start_at"')
    expect(params).not.toContain('active')
  })

  it('leaves out a link with no row of the person behind it (a suppressed or cancelled one)', async () => {
    await importedColors(USER)
    expect(proxy.calls[0]!.sql).toContain(
      '("events"."id" is not null or "event_series"."id" is not null)',
    )
  })

  it('returns the person’s own ids and the colour only: no link column', async () => {
    await importedColors(USER)
    const columns = selected(proxy.calls[0]!.sql)
    expect(columns).toBe(
      'select "events"."id", "event_series"."id", "google_import_calendars"."background_color"',
    )
  })

  it('folds the rows into an event map and a series map', async () => {
    proxy.rows = [
      [EVENT, null, '#0b8043'],
      [OVERRIDE, null, '#d50000'],
      [null, SERIES, '#039be5'],
    ]
    expect(await importedColors(USER)).toEqual({
      events: new Map([
        [EVENT, '#0b8043'],
        [OVERRIDE, '#d50000'],
      ]),
      series: new Map([[SERIES, '#039be5']]),
    })
  })

  it('answers empty maps for a person with no import', async () => {
    expect(await importedColors(USER)).toEqual({ events: new Map(), series: new Map() })
  })
})

// #429: every row an import link points at, so Cy's context block can leave
// them out. Wider than importedTargets: kept, past and completed rows too.
describe('importedRowIds', () => {
  it("reads one person's links in one statement", async () => {
    await importedRowIds(USER)
    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.sql).toContain('from "google_event_links"')
    expect(proxy.calls[0]!.sql).toContain('"google_event_links"."user_id" = $')
    // The links, the merge records, and the records that list sessions.
    expect(proxy.calls[0]!.params).toEqual([USER, USER, USER])
  })

  it('narrows by no link state or kind, and by no row status or time', async () => {
    await importedRowIds(USER)
    const { sql, params } = proxy.calls[0]!
    expect(sql).not.toContain('"state"')
    expect(sql).not.toContain('"kind"')
    expect(sql).not.toContain('"status"')
    expect(sql).not.toContain('"start_at"')
    expect(params).not.toContain('active')
  })

  it('returns an event id and a series id only: no Google id, calendar or etag', async () => {
    await importedRowIds(USER)
    const columns = selected(proxy.calls[0]!.sql)
    // Two columns, from the links and from the merge records alike.
    expect(columns).toMatch(/^\(?select [^,]+, [^,]+$/)
    const sql = proxy.calls[0]!.sql.replace(/\s+/g, ' ')
    expect(sql).toContain(
      '(select "google_event_links"."event_id" as event_id, "google_event_links"."series_id" as series_id from',
    )
    expect(sql).toContain('union all select event_id, series_id from')
    expect(columns).not.toMatch(/google_event_id|calendar_id|etag|exdates|ical_uid/)
  })

  it('folds the rows into the linked events and the linked series', async () => {
    // [event id, series id], as the statement selects them.
    proxy.rows = [
      [EVENT, null],
      [KEPT_OVERRIDE, null],
      [null, SERIES],
      // A cancelled slot's link names its series again.
      [null, SERIES],
      [null, FIXED_SERIES],
      // A suppressed link points at nothing.
      [null, null],
    ]
    expect(await importedRowIds(USER)).toEqual({
      events: new Set([EVENT, KEPT_OVERRIDE]),
      series: new Set([SERIES, FIXED_SERIES]),
    })
  })

  it('answers empty sets for a person with no import', async () => {
    expect(await importedRowIds(USER)).toEqual({ events: new Set(), series: new Set() })
  })
})

describe('googleLinkedSeries (cybond-specs#57, merge)', () => {
  it('reads nothing for no series', async () => {
    expect(await googleLinkedSeries(USER, [])).toEqual(new Set())
    expect(proxy.calls).toHaveLength(0)
  })

  it('reads one person’s links of any kind or state, to the series or to one of its events', async () => {
    await googleLinkedSeries(USER, [SERIES, FIXED_SERIES])
    expect(proxy.calls).toHaveLength(1)
    const { sql, params } = proxy.calls[0]!
    expect(selected(sql)).toBe('select "google_event_links"."series_id", "events"."series_id"')
    expect(sql).toContain('"google_event_links"."user_id" = $')
    expect(sql).toContain('"events"."id" = "google_event_links"."event_id"')
    expect(sql).toContain('"events"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"google_event_links"."series_id" in (')
    expect(sql).toContain('"events"."series_id" in (')
    expect(sql).not.toContain('"state"')
    expect(params).toEqual([USER, SERIES, FIXED_SERIES, SERIES, FIXED_SERIES])
  })

  it('answers the asked series a link names, and no other', async () => {
    proxy.rows = [
      [SERIES, null],
      [null, FIXED_SERIES],
      [EVENT, null],
    ]
    expect(await googleLinkedSeries(USER, [SERIES, FIXED_SERIES])).toEqual(
      new Set([SERIES, FIXED_SERIES]),
    )
  })
})

describe('importedSeriesAmong', () => {
  it('asks once for the active series links of one person among those series', async () => {
    proxy.rows = [[SERIES]]
    expect(await importedSeriesAmong(USER, [SERIES, FIXED_SERIES])).toEqual(new Set([SERIES]))
    expect(proxy.calls).toHaveLength(1)
    const { sql, params } = proxy.calls[0]!
    expect(sql).toContain(
      '("google_event_links"."user_id" = $1 and "google_event_links"."series_id" in ($2, $3) and "google_event_links"."kind" = $4 and "google_event_links"."state" = $5)',
    )
    expect(params).toEqual([USER, SERIES, FIXED_SERIES, 'series', 'active'])
  })

  it('asks nothing for no series', async () => {
    expect(await importedSeriesAmong(USER, [])).toEqual(new Set())
    expect(proxy.calls).toHaveLength(0)
  })
})

describe('isImportedSeries (cybond-specs#58)', () => {
  it('asks for one person’s active series link to that series alone', async () => {
    expect(await isImportedSeries(USER, SERIES)).toBe(false)
    expect(proxy.calls).toHaveLength(1)
    const { sql, params } = proxy.calls[0]!
    expect(sql).toContain(
      '("google_event_links"."user_id" = $1 and "google_event_links"."series_id" = $2 and "google_event_links"."kind" = $3 and "google_event_links"."state" = $4)',
    )
    expect(params).toEqual([USER, SERIES, 'series', 'active', 1])
  })

  it('answers yes when a link names it', async () => {
    proxy.rows = [[SERIES]]
    expect(await isImportedSeries(USER, SERIES)).toBe(true)
  })
})
