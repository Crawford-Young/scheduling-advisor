import { beforeEach, describe, expect, it, vi } from 'vitest'
import { auth } from '@/auth'
import { EVENTS_GROUP_LIMIT } from '@/lib/events-view'
import { googleLinkedSeries } from '@/server/google-import/links'
import { getAddChoices } from './series-added'

// What "Add to series" offers (cybond-specs#46), read through a real drizzle
// query builder on the pg-proxy driver. That it offers what the server takes is
// proved in tests/integration/series-added-reads.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[],
}))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      const call = { sql, params }
      proxy.calls.push(call)
      return { rows: proxy.respond(call) }
    }),
  }
})
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/google-import/links', () => ({ googleLinkedSeries: vi.fn() }))

const USER_ID = 'user-1'
const NOW = new Date('2026-03-04T12:00:00.000Z')
const START = '2026-03-06T09:00:00.000Z'

beforeEach(() => {
  vi.resetAllMocks()
  proxy.calls.length = 0
  proxy.respond = () => []
  vi.mocked(auth).mockResolvedValue({ user: { id: USER_ID } } as never)
  vi.mocked(googleLinkedSeries).mockResolvedValue(new Set())
})

describe('getAddChoices', () => {
  it('signed out: nothing to choose, and no query runs', async () => {
    vi.mocked(auth).mockResolvedValue(null as never)

    expect(await getAddChoices(NOW)).toEqual({ events: [], series: [] })
    expect(proxy.calls).toHaveLength(0)
  })

  it('offers the events and the series read, leaving out a series from Google', async () => {
    proxy.respond = ({ sql }) =>
      sql.includes('from "event_series"')
        ? [
            ['s1', 'Run', true],
            ['s2', 'Standup', false],
          ]
        : [['e1', 'Park loop', START, null, true]]
    vi.mocked(googleLinkedSeries).mockResolvedValue(new Set(['s2']))

    expect(await getAddChoices(NOW)).toEqual({
      events: [
        { id: 'e1', title: 'Park loop', startAt: new Date(START), endAt: null, allDay: true },
      ],
      series: [{ id: 's1', title: 'Run', hasTarget: true }],
    })
    expect(googleLinkedSeries).toHaveBeenCalledExactlyOnceWith(USER_ID, ['s1', 's2'])
  })

  it("reads only the session user's rows, each list capped", async () => {
    await getAddChoices(NOW)

    expect(proxy.calls).toHaveLength(2)
    for (const { sql, params } of proxy.calls) {
      const users = [...sql.matchAll(/"user_id" = \$(\d+)/g)].map(
        (match) => params[Number(match[1]) - 1],
      )
      expect(users.length).toBeGreaterThan(0)
      expect(new Set(users)).toEqual(new Set([USER_ID]))
      expect(params.at(-1)).toBe(EVENTS_GROUP_LIMIT)
    }
  })
})
