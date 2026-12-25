// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The days a save tells sessions apart by, as the SQL it sends. Postgres proof:
// tests/integration/series-zone-names.pg.test.ts and series-title-days.pg.test.ts.

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: drizzle(async () => ({ rows: [] })) }
})

import type { SQLWrapper } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { holdsLeftTime, titleSharing } from '@/server/core/title-sharing'

beforeEach(() => {
  vi.resetAllMocks()
})

const NEW_YORK = 'America/New_York'
const NOW = new Date('2027-01-05T09:30:00.000Z')
/** Weeks past the usual horizon. */
const FAR = Date.parse('2027-06-01T12:00:00.000Z')

/** The bounds and offsets the step sends, for a save of a series in `zone`. */
function sent(zone: string, startsMs: readonly (number | null)[], editedStart?: Date): unknown[] {
  const { before } = titleSharing({
    userId: 'user-a',
    seriesId: 'series-a',
    before: {
      title: 'Gym',
      slots: [],
      dayVariants: [],
      details: [],
      locationVisible: true,
      descriptionVisible: true,
    } as unknown as Parameters<typeof titleSharing>[0]['before'],
    passes: true,
    zone,
    now: NOW,
    startsMs,
    editedStart,
  })
  const { sql, params } = new PgDialect().sqlToQuery((before[0] as unknown as SQLWrapper).getSQL())
  const at = Number(/\(\$(\d+)::int\[\]\)\[width_bucket\(/.exec(sql)![1])
  expect(sql).not.toContain('at time zone')
  expect(params).not.toContain(zone)
  return params.slice(at - 1, at + 1)
}

describe('the offsets a save tells days by', () => {
  it('reach from before now to past the last session, each change named', () => {
    expect(sent(NEW_YORK, [FAR, null])).toEqual([
      '{-18000,-14400}',
      '{2027-01-04T08:30:00.000Z,2027-03-14T07:00:00.000Z,2027-07-03T13:00:00.000Z}',
    ])
  })

  it('reach back to an earlier session the save names', () => {
    expect(sent(NEW_YORK, [], new Date('2026-10-20T12:00:00.000Z'))).toEqual([
      '{-14400,-18000,-14400}',
      expect.stringMatching(
        /^\{2026-10-19T11:00:00\.000Z,2026-11-01T06:00:00\.000Z,2027-03-14T07:00:00\.000Z,/,
      ),
    ])
  })

  it('hold on past fifty years either way', () => {
    const [seconds, bounds] = sent('Asia/Kathmandu', [Date.UTC(2400, 0)], new Date('1700-01-01'))
    expect(seconds).toMatch(/^\{19800,20700\}$/)
    expect(bounds).toMatch(/^\{-infinity,1985-12-31T18:30:00\.000Z,infinity\}$/)
  })

  it('read a zone nobody knows as UTC', () => {
    expect(sent('Bogus/Zone', [])[0]).toBe('{0}')
  })
})

describe('holdsLeftTime', () => {
  const at = (iso: string): number => Date.parse(iso)

  it.each([
    ['no session', null, false],
    [
      'one a day',
      [
        [at('2027-01-06T15:00Z'), 0],
        [at('2027-01-07T15:00Z'), 0],
        [null, 0],
      ],
      false,
    ],
    [
      'two on one local day',
      [
        [at('2027-01-06T15:00Z'), 0],
        [at('2027-01-07T03:00Z'), 0],
      ],
      true,
    ],
    [
      'two on one UTC day alone',
      [
        [at('2027-01-06T04:00Z'), 0],
        [at('2027-01-06T23:00Z'), 0],
      ],
      false,
    ],
    ['one numbered for an extra time', [[at('2027-01-06T15:00Z'), 3]], true],
  ] as const)('a series with %s', (_case, sessions, expected) => {
    expect(holdsLeftTime({ lastStartMs: null, sessions }, NEW_YORK)).toBe(expected)
  })
})
