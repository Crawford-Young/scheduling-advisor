// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: drizzle(async () => ({ rows: [] })) }
})

import { PgDialect } from 'drizzle-orm/pg-core'
import {
  addStarts,
  allDaySpan,
  heldSeriesIds,
  releasedOverrideSlots,
  releasedRowStarts,
} from './released-starts'

const A = new Date('2027-03-08T12:00:00Z')
const B = new Date('2027-03-10T12:00:00Z')

describe('addStarts', () => {
  it('groups the starts by series, beside those already there, and skips a row with neither', () => {
    const into = new Map([['s1', new Set([A.getTime()])]])
    addStarts(into, [
      { seriesId: 's1', startAt: B },
      { seriesId: 's2', startAt: A },
      { seriesId: null, startAt: A },
      { seriesId: 's3', startAt: null },
    ])
    expect(into).toEqual(
      new Map([
        ['s1', new Set([A.getTime(), B.getTime()])],
        ['s2', new Set([A.getTime()])],
      ]),
    )
  })
})

describe('allDaySpan', () => {
  const ROW = { startAt: A, endAt: B, allDay: true }

  it('gives an all-day row its stored span, and any other row none', () => {
    expect(allDaySpan(ROW)).toEqual({ startAt: A, endAt: B })
    expect(allDaySpan({ ...ROW, allDay: false })).toBeNull()
    expect(allDaySpan({ ...ROW, endAt: null })).toBeNull()
    expect(allDaySpan({ ...ROW, startAt: null })).toBeNull()
  })
})

// What the reads find is pinned on Postgres (google-import-released-starts.pg.test.ts, #900).
describe('the reads of what an ended copy of a meeting still fills (#900)', () => {
  it('leave out a deselected calendar’s series, and read one user’s rows alone', () => {
    for (const query of [releasedRowStarts('user-1'), releasedOverrideSlots('user-1')]) {
      const { sql, params } = query.toSQL()
      expect(sql).toContain('"released"."user_id" = "google_event_links"."user_id"')
      expect(sql).toContain('"released"."released_at" is not null')
      expect(sql).toContain('"released"."etag" <> ')
      expect(params).toContain('deselected')
      expect(params).toContain('user-1')
    }
  })

  it('read the fixed rows alone when asked, for the slots that hold a whole day', () => {
    expect(releasedRowStarts('user-1', 'fixed').toSQL().sql).toContain('"events"."fixed" = ')
    expect(releasedRowStarts('user-1').toSQL().sql).not.toContain('"events"."fixed" = ')
  })
})

// Which rows hold is pinned on Postgres (held-day-refill.pg.test.ts, #1119).
describe('heldSeriesIds', () => {
  it('asks of a fixed row alone, for the live series of the row’s own person', () => {
    const { sql } = new PgDialect().sqlToQuery(heldSeriesIds())
    expect(sql).toMatch(/^case when "events"\."fixed" then array\(.*\) end$/)
    expect(sql).toContain('"google_event_links"."released_at" is null')
    expect(sql).toContain('"events"."user_id" = "google_event_links"."user_id"')
  })
})
