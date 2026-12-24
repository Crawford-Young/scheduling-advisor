import { describe, expect, it, vi } from 'vitest'

// A real query builder with no database behind it: the condition is only rendered.
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: drizzle(async () => ({ rows: [] })) }
})

// The import tables are named under src/server/google-import alone
// (tests/unit/google-import-privacy.test.ts), so its condition stands in here.
vi.mock('@/server/google-import/skip-slots', () => ({ notLinked: () => sql.raw('not_linked') }))

import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { replacedBySeriesEdit } from './series-replaced'

const NOW = new Date('2026-12-24T08:00:00.000Z')

describe('replacedBySeriesEdit', () => {
  it('names the upcoming rows of a series that nothing keeps', () => {
    const query = new PgDialect().sqlToQuery(replacedBySeriesEdit(NOW))

    expect(query.sql).toBe(
      'coalesce(("events"."series_id" is not null and "events"."status" = $1' +
        ' and "events"."start_at" > $2 and ("events"."fixed" = $3 or exists' +
        ' (select "id" from "event_series" where ("event_series"."id" = "events"."series_id"' +
        ' and "event_series"."fixed" = $4))) and not exists' +
        ' (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")' +
        ' and not_linked), false)',
    )
    expect(query.params).toEqual(['pending', NOW.toISOString(), false, true])
  })
})
