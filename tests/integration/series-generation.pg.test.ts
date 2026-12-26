import { beforeAll, describe, expect, it, vi } from 'vitest'

// The rule edit's rebuild reads (#301) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). An all-day
// occurrence saved in another zone starts before the series' local midnight;
// once it is under way, the rebuild must still see it and keep its span free.
// Nothing is mocked but `server-only`: the reads' WHERE clauses run as SQL.

vi.mock('server-only', () => ({}))

import { and, asc, eq, gte } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { planSeriesGeneration } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '30100000-0000-4000-8000-000000000301'
const NEW_YORK = 'America/New_York'
/** 08:00 in New York: 13:00Z in January. */
const EIGHT_AM_MINUTES = 8 * 60
const DURATION_MIN = 30
/** The rule edit's instant: 07:00 on New York's Jan 7. */
const NOW = new Date('2026-01-07T12:00:00.000Z')
const WINDOW = { from: NOW, to: new Date('2026-01-09T00:00:00.000Z') }
/** All of Tokyo's Jan 7, saved by a browser in Tokyo: under way at NOW. */
const TOKYO_JAN_7 = {
  startAt: new Date('2026-01-06T15:00:00.000Z'),
  endAt: new Date('2026-01-07T14:59:00.000Z'),
}
const JAN_7_SLOT = '2026-01-07T13:00:00.000Z'
const JAN_8_SLOT = '2026-01-08T13:00:00.000Z'
/** The options `updateSeriesFor` passes on a rule change. */
const RULE_EDIT = {
  sharingChoices: 'afterwards',
  skipFixedDays: true,
  skipStartedDay: true,
} as const

interface KeptRow {
  readonly startAt: Date
  readonly endAt: Date
  readonly allDay: boolean
  readonly fixed: boolean
  readonly status: 'pending' | 'completed'
}

/** A daily 08:00 New York series holding one earlier occurrence, rebuilt as a rule edit does. */
async function rebuildBeside(kept: KeptRow): Promise<string[]> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Morning run',
      freq: 'daily',
      startMinutes: EIGHT_AM_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: NEW_YORK,
      generatedThrough: NOW,
    })
    .returning()
  await db.insert(events).values({ userId: OWNER, seriesId: series!.id, title: 'Kept', ...kept })

  // The rule edit sends the plan's rows in its own batch (src/server/core/series.ts).
  const plan = await planSeriesGeneration(series!, NOW, WINDOW, RULE_EDIT)
  if (plan.rows.length > 0) await db.insert(events).values(plan.rows)

  const rows = await db
    .select({ startAt: events.startAt })
    .from(events)
    .where(and(eq(events.seriesId, series!.id), gte(events.startAt, NOW)))
    .orderBy(asc(events.startAt))
  return rows.map((row) => row.startAt!.toISOString())
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-301@example.test', name: 'Owner', username: 'pg_301' })
})

describe('a rule edit beside an all-day occurrence already under way (#301)', () => {
  it('a kept fixed all-day span from another zone keeps its slot free', async () => {
    const starts = await rebuildBeside({
      ...TOKYO_JAN_7,
      allDay: true,
      fixed: true,
      status: 'pending',
    })

    expect(starts).toEqual([JAN_8_SLOT])
  })

  it('holds its span whatever its status, as a started day does', async () => {
    const starts = await rebuildBeside({
      ...TOKYO_JAN_7,
      allDay: true,
      fixed: false,
      status: 'completed',
    })

    expect(starts).toEqual([JAN_8_SLOT])
  })

  it('a several-day all-day span begun days before the window still holds its slots', async () => {
    const starts = await rebuildBeside({
      startAt: new Date('2026-01-03T15:00:00.000Z'),
      endAt: new Date('2026-01-08T14:59:00.000Z'),
      allDay: true,
      fixed: false,
      status: 'pending',
    })

    expect(starts).toEqual([])
  })

  it('a timed occurrence over the same span keeps the local-day rule: its day is Jan 6', async () => {
    const starts = await rebuildBeside({
      ...TOKYO_JAN_7,
      allDay: false,
      fixed: true,
      status: 'pending',
    })

    expect(starts).toEqual([JAN_7_SLOT, JAN_8_SLOT])
  })
})
