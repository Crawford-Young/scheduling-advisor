// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The queries only the phone app's reads need, as the SQL that would reach
// Postgres: each names its owner. The ones the MCP reads share are run against
// two people's rows in reads.test.ts, and all of them against a real Postgres
// in tests/integration/api-v1-reads.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}
const proxy = vi.hoisted(() => ({ calls: [] as Call[], rows: [] as unknown[][] }))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      proxy.calls.push({ sql, params })
      return { rows: proxy.rows }
    }),
  }
})

import {
  checkInRow,
  checkInRows,
  personRow,
  profilePrefs,
  readsOn24hClock,
} from '@/server/core/read-rows'

const USER = 'user-a'
const EVENT = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const UPDATED = '2026-01-05 09:30:00.123+00'

beforeEach(() => {
  vi.resetAllMocks()
  proxy.calls.length = 0
  proxy.rows = []
})

describe('personRow', () => {
  it('reads the user’s own name, zone and units and nothing else of theirs', async () => {
    proxy.rows = [['Sam', 'Europe/Paris', 'kg', 'km']]
    await expect(personRow(USER)).resolves.toEqual({
      name: 'Sam',
      timezone: 'Europe/Paris',
      massUnit: 'kg',
      distanceUnit: 'km',
    })
    expect(proxy.calls[0]!.sql).toMatch(/^select "name", "timezone", "\w+", "\w+" from "users" /)
    expect(proxy.calls[0]!.sql).toContain('where "users"."id" = $1')
    expect(proxy.calls[0]!.params[0]).toBe(USER)
  })

  it('answers undefined for a user since deleted', async () => {
    await expect(personRow(USER)).resolves.toBeUndefined()
  })
})

describe('readsOn24hClock', () => {
  it('reads the user’s own preference, false until they choose', async () => {
    await expect(readsOn24hClock(USER)).resolves.toBe(false)
    proxy.rows = [[true]]
    await expect(readsOn24hClock(USER)).resolves.toBe(true)
    expect(proxy.calls[1]!.sql).toContain('"calendar_prefs"."user_id" = $1')
    expect(proxy.calls[1]!.params[0]).toBe(USER)
  })
})

describe('profilePrefs', () => {
  it('has both off until the user has a preferences row', async () => {
    await expect(profilePrefs(USER)).resolves.toEqual({ use24h: false, remindersEnabled: false })
  })

  it.each([true, false])('reads the user’s own two preferences: reminders %s', async (on) => {
    proxy.rows = [[!on, on]]
    await expect(profilePrefs(USER)).resolves.toEqual({ use24h: !on, remindersEnabled: on })
    expect(proxy.calls[0]!.sql).toMatch(
      /^select "use_24h", "reminders_enabled" from "calendar_prefs" where "calendar_prefs"."user_id" = \$1 /,
    )
    expect(proxy.calls[0]!.params[0]).toBe(USER)
  })
})

describe('the check-ins', () => {
  it('are read for the owner and the events asked for', async () => {
    proxy.rows = [['c1', null, [], UPDATED, EVENT]]
    await expect(checkInRows(USER, [EVENT])).resolves.toEqual([
      {
        id: 'c1',
        routeId: null,
        results: [],
        updatedAt: new Date('2026-01-05T09:30:00.123Z'),
        eventId: EVENT,
      },
    ])
    expect(proxy.calls[0]!.sql).toContain(
      'where ("check_ins"."user_id" = $1 and "check_ins"."event_id" in ($2))',
    )
    expect(proxy.calls[0]!.params).toEqual([USER, EVENT])
  })

  it('send no query for no event', async () => {
    await expect(checkInRows(USER, [])).resolves.toEqual([])
    expect(proxy.calls).toHaveLength(0)
  })

  it('are read one at a time by owner and event', async () => {
    await expect(checkInRow(USER, EVENT)).resolves.toBeUndefined()
    expect(proxy.calls[0]!.sql).toContain(
      'where ("check_ins"."user_id" = $1 and "check_ins"."event_id" = $2)',
    )
    expect(proxy.calls[0]!.params.slice(0, 2)).toEqual([USER, EVENT])
  })
})
