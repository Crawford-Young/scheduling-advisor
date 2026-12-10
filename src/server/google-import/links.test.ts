// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// scheduling-advisor#444: which of the person's own rows the import still
// writes, for the "a Google change overwrites your edit" note. The read goes
// through a real drizzle query builder on the pg-proxy driver, as runs.test.ts
// does, so these tests hold the SQL as sent: ids only, owner-bound joins, and
// active links only.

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

import { importedTargets } from '@/server/google-import/links'

const USER = 'user-a'
const EVENT = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a01'
const OVERRIDE = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a02'
const SERIES = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a03'
const FIXED_SERIES = '0b6f6a0e-0d1c-4b7e-9a51-4f2f0f5f8a04'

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
    await importedTargets(USER)
    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.sql).toContain('from "google_event_links"')
    expect(proxy.calls[0]!.sql).toContain('"google_event_links"."user_id" = $')
    expect(proxy.calls[0]!.params).toContain(USER)
  })

  it('counts only active links, never a detached or suppressed one', async () => {
    await importedTargets(USER)
    const [read] = proxy.calls
    expect(read!.sql).toContain('"google_event_links"."state" = $')
    expect(read!.params).toContain('active')
    expect(read!.params).not.toContain('detached')
    expect(read!.params).not.toContain('suppressed')
  })

  it('joins each target on its id AND the owner, so a link never surfaces another person’s row', async () => {
    await importedTargets(USER)
    const { sql } = proxy.calls[0]!
    expect(sql).toContain('"events"."id" = "google_event_links"."event_id"')
    expect(sql).toContain('"events"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"event_series"."id" = "google_event_links"."series_id"')
    expect(sql).toContain('"event_series"."user_id" = "google_event_links"."user_id"')
  })

  it('takes a series only from its master link, never a cancelled slot’s', async () => {
    await importedTargets(USER)
    const [read] = proxy.calls
    expect(read!.sql).toContain('"google_event_links"."kind" = $')
    expect(read!.params).toContain('series')
    expect(read!.params).not.toContain('cancelled')
  })

  it('leaves out a link with no row of the person behind it (a cancelled slot, a fallback master)', async () => {
    await importedTargets(USER)
    expect(proxy.calls[0]!.sql).toContain(
      '("events"."id" is not null or "event_series"."id" is not null)',
    )
  })

  it('returns no Google id, calendar id, etag or any other link column', async () => {
    await importedTargets(USER)
    const columns = selected(proxy.calls[0]!.sql)
    expect(columns).toBe('select "events"."id", "event_series"."id", "event_series"."fixed"')
    expect(columns).not.toMatch(/google_event_id|calendar_id|etag|recurring_event_id|exdates/)
  })

  it('folds the rows into the linked events, the imported series and the unfixed ones', async () => {
    proxy.rows = [
      [EVENT, null, null],
      [OVERRIDE, null, null],
      [null, SERIES, false],
      [null, FIXED_SERIES, true],
    ]
    const targets = await importedTargets(USER)
    expect(targets.eventIds).toEqual(new Set([EVENT, OVERRIDE]))
    expect(targets.seriesIds).toEqual(new Set([SERIES, FIXED_SERIES]))
    expect(targets.unfixedSeriesIds).toEqual(new Set([SERIES]))
  })

  it('answers empty sets for a person with no import', async () => {
    const targets = await importedTargets(USER)
    expect(targets).toEqual({
      eventIds: new Set(),
      seriesIds: new Set(),
      unfixedSeriesIds: new Set(),
    })
  })
})
