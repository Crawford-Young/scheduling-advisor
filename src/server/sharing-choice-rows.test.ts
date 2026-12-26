// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The sharing choices a run that makes sessions reads (cybond-specs#64), as the
// SQL that would reach Postgres, over a real drizzle query builder on the
// pg-proxy driver.

const proxy = vi.hoisted(() => ({
  calls: [] as { readonly sql: string; readonly params: readonly unknown[] }[],
  rows: [] as unknown[][],
}))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql, params) => {
      proxy.calls.push({ sql, params })
      return { rows: proxy.rows }
    }),
  }
})

import { countedSessions, sharingChoicesOf, storedSessionsOf } from '@/server/sharing-choice-rows'

const USER = 'user-a'
const WEEKLY = { id: '11111111-1111-4111-8111-aaaaaaaaaaaa', freq: 'weekly' } as const
const DAILY = { id: '22222222-2222-4222-8222-bbbbbbbbbbbb', freq: 'daily' } as const
const YEARLY = { id: '33333333-3333-4333-8333-cccccccccccc', freq: 'yearly' } as const
const EVENT = '44444444-4444-4444-8444-dddddddddddd'
const NOW = new Date('2027-01-14T12:00:00.000Z')
const EIGHT_DAYS_AGO = '2027-01-06T12:00:00.000Z'
const A_YEAR_AGO = '2026-01-12T12:00:00.000Z'
const HELD_FROM = '2027-01-11T12:00:00.000Z'

beforeEach(() => {
  proxy.calls = []
  proxy.rows = []
})

describe('sharingChoicesOf', () => {
  it('reads every series’ choices in one query, each as far back as its frequency reaches', async () => {
    expect(await sharingChoicesOf(USER, [WEEKLY, YEARLY, DAILY], NOW)).toEqual(new Map())

    expect(proxy.calls).toHaveLength(1)
    const { sql, params } = proxy.calls[0]!
    const held = (n: number): string =>
      `exists (select 1 from jsonb_array_elements("session_sharing_choices"."held_dates") as held where (held ->> 'startAt')::timestamptz > $${n}::timestamptz)`
    const table = '"session_sharing_choices"'
    expect(sql.slice(sql.indexOf(' where '))).toBe(
      ` where (${table}."user_id" = $1 and ((${table}."series_id" in ($2, $3) and (${table}."original_start_at" > $4 or ${held(5)})) or (${table}."series_id" in ($6) and (${table}."original_start_at" > $7 or ${held(8)}))))`,
    )
    expect(params).toEqual([
      USER,
      WEEKLY.id,
      DAILY.id,
      EIGHT_DAYS_AGO,
      HELD_FROM,
      YEARLY.id,
      A_YEAR_AGO,
      HELD_FROM,
    ])
  })

  it('reads nothing for no series', async () => {
    expect(await sharingChoicesOf(USER, [], NOW)).toEqual(new Map())
    expect(proxy.calls).toEqual([])
  })
})

describe('storedSessionsOf', () => {
  it('gives each session where it was first placed: its link, else its move, else its start', async () => {
    const at = (day: number): string => `2027-01-${day}T14:00:00.000Z`
    const row = (moved: string | null, link: string | null): unknown[] => [
      EVENT,
      WEEKLY.id,
      at(20),
      moved,
      link,
      0,
      'busy',
      true,
      false,
      [
        { id: 'n1', shared: true },
        { id: 'n2', shared: false },
      ],
    ]
    proxy.rows = [row(at(19), at(18)), row(at(19), null), row(null, null)]

    const found = await storedSessionsOf(USER, [WEEKLY], NOW)

    const level = {
      visibility: 'busy',
      locationVisible: true,
      descriptionVisible: false,
      sharedBlockIds: ['n1'],
    }
    expect(found.get(WEEKLY.id)).toEqual(
      [18, 19, 20].map((day) => ({
        eventId: EVENT,
        seriesId: WEEKLY.id,
        originalStartAt: new Date(at(day)),
        seriesSlot: 0,
        level,
      })),
    )
    expect(proxy.calls[0]!.params).toEqual([USER, WEEKLY.id, EIGHT_DAYS_AGO])
  })

  it('reads nothing for no series', async () => {
    expect(await storedSessionsOf(USER, [], NOW)).toEqual(new Map())
    expect(proxy.calls).toEqual([])
  })
})

describe('countedSessions', () => {
  it('gives the rows as they are without a choice', () => {
    const rows: Parameters<typeof countedSessions>[2] = []
    const series = {} as Parameters<typeof countedSessions>[0]
    expect(countedSessions(series, [], rows)).toBe(rows)
  })
})
