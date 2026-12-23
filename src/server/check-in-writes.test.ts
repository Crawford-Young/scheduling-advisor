import { beforeEach, describe, expect, it, vi } from 'vitest'

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const calls = vi.hoisted(() => [] as Call[])

// A real query builder over a stand-in driver: each statement is recorded as Postgres would get it.
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params })
      return { rows: [] }
    }),
  }
})

import { PgDialect } from 'drizzle-orm/pg-core'
import { currentSeriesId, lockedInOrder, lockEvents, lockSeriesOfEvents } from './check-in-writes'

const USER = 'user-a'
const EVENT = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const OTHER = '22222222-2222-4222-8222-bbbbbbbbbbbb'

beforeEach(() => {
  calls.length = 0
})

describe('lockSeriesOfEvents', () => {
  it("locks the caller's own series, of the caller's own events as they are now, for key share", async () => {
    await lockSeriesOfEvents(USER, [EVENT, OTHER])

    expect(calls).toEqual([
      {
        sql: [
          'select "id" from "event_series" where ("event_series"."user_id" = $1',
          ' and "event_series"."id" in (select "series_id" from "events"',
          ' where ("events"."user_id" = $2 and "events"."id" in ($3, $4)))) for key share',
        ].join(''),
        params: [USER, USER, EVENT, OTHER],
      },
    ])
  })
})

describe('lockEvents', () => {
  it("locks the caller's own events in id order, as strongly as a foreign key does", async () => {
    await lockEvents(USER, [EVENT, OTHER])

    expect(calls).toEqual([
      {
        sql: [
          'select "id" from "events" where ("events"."user_id" = $1',
          ' and "events"."id" in ($2, $3)) order by "events"."id" for key share',
        ].join(''),
        params: [USER, EVENT, OTHER],
      },
    ])
  })
})

describe('lockedInOrder', () => {
  it("names the caller's own events, locked in id order as a status update locks them", () => {
    const { sql, params } = new PgDialect().sqlToQuery(lockedInOrder(USER, [EVENT, OTHER]).getSQL())

    expect(sql).toBe(
      [
        'select "id" from "events" where ("events"."user_id" = $1',
        ' and "events"."id" in ($2, $3)) order by "events"."id" for no key update',
      ].join(''),
    )
    expect(params).toEqual([USER, EVENT, OTHER])
  })
})

describe('currentSeriesId', () => {
  it("reads the series of the caller's own event inside the statement it sits in", () => {
    const { sql, params } = new PgDialect().sqlToQuery(currentSeriesId(USER, EVENT))

    expect(sql).toBe(
      '(select "events"."series_id" from "events" where ("events"."user_id" = $1 and "events"."id" = $2))',
    )
    expect(params).toEqual([USER, EVENT])
  })
})
