// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { drizzle as Drizzle } from 'drizzle-orm/pg-proxy'

// The statements themselves run against Postgres in
// tests/integration/send-reminders.pg.test.ts. Here: how many are sent, the
// range each one is bounded by, and what comes back.

const query = vi.hoisted(() => vi.fn())
vi.mock('@/db', async () => {
  const { drizzle } = await vi.importActual<{ drizzle: typeof Drizzle }>('drizzle-orm/pg-proxy')
  return { db: drizzle(query) }
})
vi.mock('@/lib/redis', () => ({ redis: {} }))

import {
  REMINDER_BATCH_SIZE,
  claimDueReminders,
  nextReminderDue,
  reminderCutoff,
  reminderDevices,
  releaseReminders,
  releaseStamped,
  standingSends,
} from './reminder-claims'

const NOW = new Date('2026-12-22T09:00:00.000Z')
const at = (minutes: number): Date => new Date(NOW.getTime() + minutes * 60_000)

function sent(): { readonly sql: string; readonly params: readonly unknown[] } {
  expect(query).toHaveBeenCalledTimes(1)
  const [sql, params] = query.mock.calls[0] as [string, unknown[]]
  return { sql, params }
}

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] })
})

describe('claimDueReminders', () => {
  it('claims in one update that checks the row again, bounded on start_at', async () => {
    query.mockResolvedValueOnce({
      rows: [
        ['e1', 'u1', 'Strength', at(5).toISOString(), at(50).toISOString()],
        ['e2', 'u1', 'No time', null, null],
      ],
    })
    await expect(claimDueReminders(NOW)).resolves.toEqual([
      { id: 'e1', userId: 'u1', title: 'Strength', startAt: at(5), endAt: at(50) },
    ])
    const { sql, params } = sent()
    expect(sql).toMatch(/^update "events" set "reminder_sent_at" = \$1 where /)
    // Once to pick the batch, once more on the row the update locked.
    expect(sql.match(/"reminder_sent_at" is null/g)).toHaveLength(2)
    expect(params).toEqual(
      expect.arrayContaining([
        NOW.toISOString(),
        at(-10).toISOString(),
        at(60).toISOString(),
        REMINDER_BATCH_SIZE,
      ]),
    )
  })
})

describe('nextReminderDue', () => {
  it('looks as far as a marker can live, plus the longest lead', async () => {
    query.mockResolvedValueOnce({ rows: [[at(12).toISOString()]] })
    await expect(nextReminderDue(NOW)).resolves.toEqual(at(12))
    expect(sent().params).toEqual(
      expect.arrayContaining([at(-10).toISOString(), at(90).toISOString()]),
    )
  })

  it('is null when nothing is coming up', async () => {
    query.mockResolvedValueOnce({ rows: [[null]] })
    await expect(nextReminderDue(NOW)).resolves.toBeNull()
  })
})

describe('reminderDevices', () => {
  it('asks nothing for nobody', async () => {
    await expect(reminderDevices([])).resolves.toEqual([])
    expect(query).not.toHaveBeenCalled()
  })

  it("answers each device with its owner's zone and clock format", async () => {
    query.mockResolvedValueOnce({ rows: [['u1', 'https://push.test/1', 'p', 'a', 'UTC', true]] })
    await expect(reminderDevices(['u1', 'u1'])).resolves.toEqual([
      {
        userId: 'u1',
        endpoint: 'https://push.test/1',
        p256dh: 'p',
        auth: 'a',
        timeZone: 'UTC',
        use24h: true,
      },
    ])
    expect(sent().params).toEqual(['u1'])
  })
})

describe('releaseReminders', () => {
  it('asks nothing when there is nothing to release', async () => {
    await expect(releaseReminders([], NOW)).resolves.toBe(0)
    expect(query).not.toHaveBeenCalled()
  })

  it('clears only rows that still hold this stamp, and counts them', async () => {
    query.mockResolvedValueOnce({ rows: [['e1']] })
    await expect(releaseReminders(['e1', 'e2'], NOW)).resolves.toBe(1)
    const { sql, params } = sent()
    expect(sql).toContain('"events"."reminder_sent_at" = ')
    expect(params).toEqual([null, 'e1', 'e2', NOW.toISOString()])
  })
})

describe('releaseStamped', () => {
  it("clears every row that holds this stamp, inside the claim's own window", async () => {
    query.mockResolvedValueOnce({ rows: [['e1'], ['e2']] })
    await expect(releaseStamped(NOW)).resolves.toBe(2)
    const { sql, params } = sent()
    expect(sql).toMatch(/^update "events" set "reminder_sent_at" = \$1 where /)
    expect(params).toEqual([
      null,
      false,
      at(-10).toISOString(),
      at(60).toISOString(),
      NOW.toISOString(),
    ])
  })
})

describe('standingSends', () => {
  it('answers the event and device pairs that still stand, in one read', async () => {
    query.mockResolvedValueOnce({ rows: [['e1', 'https://push.test/a']] })
    await expect(standingSends(['e1', 'e2'], NOW)).resolves.toEqual([
      { id: 'e1', endpoint: 'https://push.test/a' },
    ])
    expect(sent().params).toEqual(expect.arrayContaining(['e1', 'e2', NOW.toISOString()]))
  })
})

describe('reminderCutoff', () => {
  it('is ten minutes past the start, or the end when that comes first', () => {
    expect(reminderCutoff({ startAt: at(0), endAt: at(45) })).toEqual(at(10))
    expect(reminderCutoff({ startAt: at(0), endAt: at(4) })).toEqual(at(4))
  })
})
