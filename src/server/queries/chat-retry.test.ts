import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The rows each read answers from and the conditions it sends. What Postgres
// makes of them is tests/integration/chat-retry.pg.test.ts.

const chain = vi.hoisted(() => {
  const answers: unknown[][] = []
  const where = vi.fn()
  const query = {
    from: () => query,
    leftJoin: () => query,
    innerJoin: () => query,
    where: (condition: unknown) => {
      where(condition)
      const rows = answers.shift() ?? []
      return Object.assign(Promise.resolve(rows), { orderBy: async () => rows })
    },
  }
  return { answers, where, select: () => query }
})
vi.mock('@/db', () => ({ db: { select: chain.select } }))
vi.mock('@/server/google-import/skip-slots', () => ({
  notLinked: () => sql.raw('event_not_linked'),
  seriesNotLinked: () => sql.raw('series_not_linked'),
}))

import { eventUpdatedAt, readChangesSince, savedEventSince, savedSeriesSince } from './chat-retry'

const OWNER = 'user-1'
const SINCE = new Date('2031-03-12T15:30:00.000Z')
const BEFORE = new Date(SINCE.getTime() - 1)
const START = new Date('2031-03-14T18:00:00.000Z')

/** Every condition sent so far, as Postgres would get it. */
function conditions(): readonly { readonly sql: string; readonly params: readonly unknown[] }[] {
  return chain.where.mock.calls.map(([condition]) => new PgDialect().sqlToQuery(condition as SQL))
}

beforeEach(() => {
  vi.clearAllMocks()
  chain.answers.length = 0
})

describe('readChangesSince', () => {
  it('scopes both reads to the person and leaves out imported rows', async () => {
    expect(await readChangesSince(OWNER, SINCE)).toEqual({
      events: [],
      series: [],
    })

    const [events, series] = conditions()
    expect(events!.sql).toContain('"events"."user_id" = $1')
    expect(events!.sql).toContain('event_not_linked')
    expect(events!.sql).toContain('series_not_linked')
    expect(series!.sql).toContain('"event_series"."user_id" = $1')
    expect(series!.sql).toContain('series_not_linked')
    for (const condition of [events!, series!]) {
      expect(condition.params[0]).toBe(OWNER)
    }
  })

  it('calls an event created at `since` or later added, any other changed', async () => {
    const shown = { title: 'Strength', startAt: START, allDay: false, seriesId: null }
    chain.answers.push([
      { id: 'a', ...shown, createdAt: SINCE },
      { id: 'b', ...shown, createdAt: BEFORE },
    ])

    expect((await readChangesSince(OWNER, SINCE)).events).toEqual([
      { id: 'a', ...shown, change: 'added' },
      { id: 'b', ...shown, change: 'changed' },
    ])
  })
})

describe('savedEventSince', () => {
  const row = {
    id: 'a',
    title: 'Strength',
    startAt: START,
    endAt: null,
    allDay: false,
    seriesId: null,
  }

  it('answers the first row whose title matches as the target check matches titles', async () => {
    chain.answers.push([{ ...row, id: 'other', title: 'Stretch' }, row])

    expect(await savedEventSince(OWNER, SINCE, { title: ' STRENGTH ', startAt: START })).toEqual(
      row,
    )
    const [condition] = conditions()
    expect(condition!.sql).toContain('"events"."user_id" = $1')
    expect(condition!.sql).toContain('event_not_linked')
    expect(condition!.sql).toContain('series_not_linked')
  })

  it('answers null when no title matches', async () => {
    chain.answers.push([{ ...row, title: 'Stretch' }])

    expect(await savedEventSince(OWNER, SINCE, { title: 'Strength', startAt: START })).toBeNull()
  })
})

describe('savedSeriesSince', () => {
  const daily = {
    title: 'Run',
    freq: 'daily',
    weekdays: null,
    dayOfMonth: null,
    startMinutes: 420,
    startsAt: START,
  } as const

  it('reads no weekdays and an empty list as the same', async () => {
    const row = { id: 's', ...daily, weekdays: [] }
    chain.answers.push([row])

    expect(await savedSeriesSince(OWNER, SINCE, daily)).toEqual(row)
    expect(conditions()[0]!.sql).toContain('"event_series"."user_id" = $1')
    expect(conditions()[0]!.sql).toContain('series_not_linked')
  })

  it('matches the day of the month only when the pattern has one', async () => {
    chain.answers.push([], [])
    await savedSeriesSince(OWNER, SINCE, daily)
    await savedSeriesSince(OWNER, SINCE, { ...daily, freq: 'monthly', dayOfMonth: 9 })

    expect(conditions()[0]!.sql).not.toContain('"day_of_month"')
    expect(conditions()[1]!.sql).toContain('"event_series"."day_of_month" = $')
    expect(conditions()[1]!.params).toContain(9)
  })

  it('compares weekdays as a set', async () => {
    const wanted = { ...daily, freq: 'weekly', weekdays: [5, 1, 1] } as const
    const row = { id: 's', ...daily, freq: 'weekly', weekdays: [1, 5] }
    chain.answers.push([row], [{ ...row, weekdays: [1, 2] }], [{ ...row, weekdays: [1] }])

    expect(await savedSeriesSince(OWNER, SINCE, wanted)).toEqual(row)
    expect(await savedSeriesSince(OWNER, SINCE, wanted)).toBeNull()
    expect(await savedSeriesSince(OWNER, SINCE, wanted)).toBeNull()
  })
})

describe('eventUpdatedAt', () => {
  it('answers the stamp or null, scoped to the person', async () => {
    chain.answers.push([{ updatedAt: SINCE }], [])

    expect(await eventUpdatedAt(OWNER, 'a')).toEqual(SINCE)
    expect(await eventUpdatedAt(OWNER, 'a')).toBeNull()
    expect(conditions()[0]).toMatchObject({
      sql: '("events"."id" = $1 and "events"."user_id" = $2)',
      params: ['a', OWNER],
    })
  })
})
