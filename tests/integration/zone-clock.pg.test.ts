import { beforeAll, describe, expect, it, vi } from 'vitest'

// `zoneClock` beside Postgres's own `at time zone`, for zones both know: the
// same wall clock either side of every clock change (docs/agents/testing-and-qa.md,
// "Postgres integration tests").

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import { db } from '@/db'
import { zoneClock } from '@/server/zone-clock'
import { resetDatabase } from '../e2e/support/database'

beforeAll(resetDatabase)

const NOW = new Date('2027-01-05T09:30:00.000Z')

describe.each([
  'UTC',
  'America/New_York',
  'Europe/Berlin',
  'Australia/Lord_Howe',
  'Asia/Kathmandu',
])('the wall clock of %s', (zone) => {
  it('is what Postgres reads, every quarter hour of three years', async () => {
    const at = sql`t.at`
    const { rows } = await db.execute(
      sql`select count(*)::int as "all", count(*) filter (where ${zoneClock(zone, NOW)(at)} is distinct from (${at} at time zone ${zone}))::int as "off" from generate_series(timestamptz '2026-01-01Z', timestamptz '2029-01-01Z', interval '15 minutes') as t(at)`,
    )

    expect(rows[0]).toEqual({ all: expect.any(Number), off: 0 })
  })
})

describe('a start years ahead', () => {
  it.each(['2040-06-03T22:15:00.000Z', '2075-06-02T22:15:00.000Z'])('%s', async (iso) => {
    const at = sql`${iso}::timestamptz`
    const { rows } = await db.execute(
      sql`select ${zoneClock('Europe/Berlin', NOW)(at)} = (${at} at time zone 'Europe/Berlin') as "same"`,
    )

    expect(rows[0]).toEqual({ same: true })
  })
})

describe('a start with no time', () => {
  it('has no wall clock', async () => {
    const at = sql`null::timestamptz`
    const { rows } = await db.execute(sql`select ${zoneClock('UTC', NOW)(at)} as "wall"`)

    expect(rows[0]).toEqual({ wall: null })
  })
})
