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

/** Whether the link's calendar is an Outlook one, as drizzle writes it. */
const FROM_OUTLOOK = '"google_event_links"."calendar_id" like $2'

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

  it('returns the person’s own ids, two booleans and a series’ fixed: no link column', async () => {
    await importedTargets(USER, NOW)
    const columns = selected(proxy.calls[0]!.sql)
    expect(columns).toBe(
      `select "events"."id", ${FOLLOWED}, "event_series"."id", "event_series"."fixed", ${FROM_OUTLOOK}`,
    )
    expect(proxy.calls[0]!.params.slice(0, 2)).toEqual(['active', 'outlook:%'])
    // The calendar id is only compared: whose calendar it is leaves, never the id.
    expect(columns.replace(FROM_OUTLOOK, '')).not.toMatch(
      /google_event_id|calendar_id|etag|exdates/,
    )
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

  it('names the rows an Outlook calendar’s link points at, and no Google one', async () => {
    proxy.rows = [
      [EVENT, true, null, null, false],
      [OVERRIDE, true, null, null, true],
      [KEPT_OVERRIDE, false, null, null, true],
      [null, true, SERIES, false, true],
      [null, true, FIXED_SERIES, true, false],
    ]
    const targets = await importedTargets(USER, NOW)
    expect(targets.outlookIds).toEqual(new Set([OVERRIDE, KEPT_OVERRIDE, SERIES]))
  })

  it('answers empty sets for a person with no import', async () => {
    const targets = await importedTargets(USER, NOW)
    expect(targets).toEqual({
      eventIds: new Set(),
      keptEventIds: new Set(),
      seriesIds: new Set(),
      unfixedSeriesIds: new Set(),
      outlookIds: new Set(),
    })
  })
})

// #674 part C: the Google calendar colour of the person's own imported rows,
// for their own calendar page only.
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
    expect(proxy.calls[0]!.params).toContain(USER)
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
    expect(columns).toMatch(/^select [^,]+, [^,]+$/)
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
    expect(await googleLinkedSeries(USER, [])).toEqual(new Map())
    expect(proxy.calls).toHaveLength(0)
  })

  it('reads one person’s links of any kind or state, to the series or to one of its events', async () => {
    await googleLinkedSeries(USER, [SERIES, FIXED_SERIES])
    expect(proxy.calls).toHaveLength(1)
    const { sql, params } = proxy.calls[0]!
    expect(selected(sql)).toBe(
      'select "google_event_links"."series_id", "events"."series_id", "google_event_links"."calendar_id" like $1',
    )
    expect(sql).toContain('"google_event_links"."user_id" = $')
    expect(sql).toContain('"events"."id" = "google_event_links"."event_id"')
    expect(sql).toContain('"events"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"google_event_links"."series_id" in (')
    expect(sql).toContain('"events"."series_id" in (')
    expect(sql).not.toContain('"state"')
    expect(params).toEqual(['outlook:%', USER, SERIES, FIXED_SERIES, SERIES, FIXED_SERIES])
  })

  it('answers the asked series a link names with its provider, and no other', async () => {
    proxy.rows = [
      [SERIES, null, false],
      [null, FIXED_SERIES, true],
      [EVENT, null, false],
    ]
    expect(await googleLinkedSeries(USER, [SERIES, FIXED_SERIES])).toEqual(
      new Map([
        [SERIES, 'google'],
        [FIXED_SERIES, 'outlook'],
      ]),
    )
  })

  it.each([
    ['Google links the series', false],
    ['Outlook links the series', true],
  ])('answers Google when %s and the other an event of it', async (_case, seriesFromOutlook) => {
    const rows = [
      [SERIES, null, seriesFromOutlook],
      [null, SERIES, !seriesFromOutlook],
    ]
    proxy.rows = rows
    expect(await googleLinkedSeries(USER, [SERIES])).toEqual(new Map([[SERIES, 'google']]))
    proxy.rows = rows.toReversed()
    expect(await googleLinkedSeries(USER, [SERIES])).toEqual(new Map([[SERIES, 'google']]))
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
