// @vitest-environment node
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

// The link that keeps a listed session's day, as the SQL that would reach
// Postgres. The rows are proved in tests/integration/series-merge-google.pg.test.ts.

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }))
vi.mock('@/db', () => ({ db: { execute } }))

import { keepListedDays } from '@/server/google-import/listed-days'

const USER = 'user-a'

describe('keepListedDays', () => {
  it('links only sessions of the person that the condition selects and no link names', () => {
    keepListedDays(USER, sql`"events"."title" = ${'left behind'}`)

    const query = new PgDialect().sqlToQuery(execute.mock.lastCall![0])
    expect(query.sql).toMatch(
      /where "events"\."user_id" = \$\d+ and "events"\."start_at" is not null and "events"\."title" = /,
    )
    expect(query.sql).toContain('and not exists (select 1 from "google_event_links" as named')
    expect(query.params).toEqual(['listed', USER, USER, USER, 'merged', USER, 'left behind'])
  })

  it('takes back only a link that names no row', () => {
    keepListedDays(USER, sql`true`)

    const query = new PgDialect().sqlToQuery(execute.mock.lastCall![0])
    expect(query.sql).toContain(
      `where standing.kind in ('instance', 'override') and standing.event_id is null`,
    )
  })
})
