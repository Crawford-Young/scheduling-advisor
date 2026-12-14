import { describe, expect, it, vi } from 'vitest'

// A real query builder with no database behind it: the conditions are only rendered.
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: drizzle(async () => ({ rows: [] })) }
})

import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { hasCheckIn, noCheckIn } from './check-in-kept'

/** A condition as the text Postgres would get. */
function rendered(condition: SQL): string {
  return new PgDialect().sqlToQuery(condition).sql
}

/** The subquery: any check-in naming the statement's own event row. */
const CHECK_IN_OF_THE_ROW =
  'select "id" from "check_ins" where "check_ins"."event_id" = "events"."id"'

// #771: a series rebuild's DELETE keeps a row that carries a check-in, and the
// rebuild's read sees the same rows as kept. Both conditions name the row by
// its id alone: a check-in only ever names its own person's event.
describe('the check-in conditions of an `events` statement (#771)', () => {
  it('noCheckIn keeps out every row a check-in names', () => {
    expect(rendered(noCheckIn())).toBe(`not exists (${CHECK_IN_OF_THE_ROW})`)
  })

  it('hasCheckIn is its complement: only the rows a check-in names', () => {
    expect(rendered(hasCheckIn())).toBe(`exists (${CHECK_IN_OF_THE_ROW})`)
  })
})
