import { beforeAll, describe, expect, it, vi } from 'vitest'

// The milestone done-event picker's read (#279) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"): it keeps the
// events nearest the goal's target date, so a race past the first
// MAX_DONE_EVENT_OPTIONS events is still listed. The owner and one-off bounds
// and the order are the SQL's, so only the session (auth()) is mocked.

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { getDoneEventOptions, MAX_DONE_EVENT_OPTIONS } from '@/server/queries/goals'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '5a000000-0000-4000-8000-00000000005a'
const OTHER = '5b000000-0000-4000-8000-00000000005b'
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const ISO_DATE_LENGTH = 10
/** One-off events on each of the next this-many days: more than the picker lists. */
const DAILY_EVENTS = 60
/** The race day: past the first MAX_DONE_EVENT_OPTIONS of those events. */
const RACE_IN_DAYS = 58
const DAYS_AGO = 3
const NINE_AM_MINUTES = 540
const HALF_HOUR_MIN = 30

/** One reference instant for the file, so seed and expectation never straddle 00:00 UTC. */
const TODAY_MIDNIGHT = Math.floor(Date.now() / DAY_MS) * DAY_MS

function dayAt(days: number): Date {
  return new Date(TODAY_MIDNIGHT + days * DAY_MS + 9 * HOUR_MS)
}

function dateIn(days: number): string {
  return dayAt(days).toISOString().slice(0, ISO_DATE_LENGTH)
}

function oneOff(userId: string, title: string, days: number): typeof events.$inferInsert {
  return {
    userId,
    title,
    startAt: dayAt(days),
    endAt: new Date(dayAt(days).getTime() + HOUR_MS),
  }
}

describe('getDoneEventOptions on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values([
      { id: OWNER, email: 'done-options-owner@example.com' },
      { id: OTHER, email: 'done-options-other@example.com' },
    ])
    const [series] = await db
      .insert(eventSeries)
      .values({
        userId: OWNER,
        title: 'Daily run',
        freq: 'daily',
        startMinutes: NINE_AM_MINUTES,
        durationMin: HALF_HOUR_MIN,
        timeZone: 'UTC',
      })
      .returning({ id: eventSeries.id })
    await db
      .insert(events)
      .values([
        ...Array.from({ length: DAILY_EVENTS }, (_, i) => oneOff(OWNER, `Day ${i + 1}`, i + 1)),
        oneOff(OWNER, 'Long gone', -DAYS_AGO),
        oneOff(OTHER, 'Someone else’s race', RACE_IN_DAYS),
        { ...oneOff(OWNER, 'Series run', RACE_IN_DAYS), seriesId: series!.id },
      ])
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  })

  it('lists the caller’s own one-offs nearest the target date, soonest first, capped', async () => {
    const options = await getDoneEventOptions(dateIn(RACE_IN_DAYS))
    const titles = options.map((o) => o.title)

    expect(options).toHaveLength(MAX_DONE_EVENT_OPTIONS)
    // The race day and the days after it, though 50 events come before it.
    expect(titles).toContain(`Day ${RACE_IN_DAYS}`)
    expect(titles.at(-1)).toBe(`Day ${DAILY_EVENTS}`)
    // The cap drops the events furthest from the race: the first ones.
    expect(titles[0]).toBe(`Day ${DAILY_EVENTS - MAX_DONE_EVENT_OPTIONS + 1}`)
    expect(titles).not.toContain('Day 1')
    // Never another user's event, a series event, or one long past.
    expect(titles).not.toContain('Someone else’s race')
    expect(titles).not.toContain('Series run')
    expect(titles).not.toContain('Long gone')
    // Soonest first.
    const starts = options.map((o) => o.startAt.getTime())
    expect(starts).toEqual([...starts].sort((a, b) => a - b))
  })

  it('lists the soonest events when the target date is near', async () => {
    const titles = (await getDoneEventOptions(dateIn(1))).map((o) => o.title)
    expect(titles[0]).toBe('Day 1')
    expect(titles.at(-1)).toBe(`Day ${MAX_DONE_EVENT_OPTIONS}`)
  })
})
