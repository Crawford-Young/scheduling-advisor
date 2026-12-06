import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn() },
}))

let selectRows: Array<Record<string, unknown>> = []
const whereMock = vi.fn<(condition: SQL) => Array<Record<string, unknown>>>(() => selectRows)
vi.mock('@/db', () => {
  const from = vi.fn(() => ({ where: whereMock }))
  const select = vi.fn(() => ({ from }))
  return { db: { select } }
})

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { getEventsForDay } from './day-events'

// The browser's local June 2 in Chicago (CDT, UTC-5): a UTC-day filter on
// "2026-06-02" would read 00:00Z–24:00Z and miss everything after 19:00 local.
const CHICAGO_JUNE_2 = {
  dayStart: '2026-06-02T05:00:00.000Z',
  dayEnd: '2026-06-03T05:00:00.000Z',
} as const

/** The rendered WHERE clause the action sent to the driver. */
function renderedWhere(): { readonly sql: string; readonly params: readonly unknown[] } {
  const condition = whereMock.mock.calls[0]![0]
  return new PgDialect().sqlToQuery(condition)
}

describe('getEventsForDay', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    selectRows = []
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never)
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  })

  it('rate-limits by the session user and returns an empty array when limited, without touching the DB', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await getEventsForDay(CHICAGO_JUNE_2)).toEqual([])
    expect(ratelimit.limit).toHaveBeenCalledWith('u1')
    expect(whereMock).not.toHaveBeenCalled()
  })

  it('fails OPEN when the rate limiter is unreachable: reports it and still reads', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await getEventsForDay(CHICAGO_JUNE_2)

    expect(whereMock).toHaveBeenCalledTimes(1)
    expect(reported).toHaveBeenCalledTimes(1)
    reported.mockRestore()
  })

  it('does not spend a rate-limit token on a signed-out call', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await getEventsForDay(CHICAGO_JUNE_2)
    expect(ratelimit.limit).not.toHaveBeenCalled()
  })

  it('returns an empty array when unauthenticated, without touching the DB', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getEventsForDay(CHICAGO_JUNE_2)).toEqual([])
    expect(whereMock).not.toHaveBeenCalled()
  })

  it('returns an empty array for an invalid range, without touching the DB', async () => {
    const MORE_THAN_MAX = '2026-06-04T05:00:00.000Z'
    expect(await getEventsForDay({ dayStart: '2026-06-02', dayEnd: '2026-06-03' })).toEqual([])
    expect(
      await getEventsForDay({ dayStart: CHICAGO_JUNE_2.dayEnd, dayEnd: CHICAGO_JUNE_2.dayStart }),
    ).toEqual([])
    expect(await getEventsForDay({ ...CHICAGO_JUNE_2, dayEnd: MORE_THAN_MAX })).toEqual([])
    expect(await getEventsForDay('2026-06-02' as never)).toEqual([])
    expect(whereMock).not.toHaveBeenCalled()
  })

  it("selects the caller's events overlapping the sent range, not a server-local day", async () => {
    await getEventsForDay(CHICAGO_JUNE_2)
    const { sql, params } = renderedWhere()
    // Scoped to the session user; starts before the range ends; ends after it
    // starts (half-open), or, with no end, starts inside it.
    expect(sql).toBe(
      '("events"."user_id" = $1 and "events"."start_at" < $2 and ("events"."end_at" > $3 or "events"."start_at" >= $4))',
    )
    expect(params).toEqual([
      'u1',
      CHICAGO_JUNE_2.dayEnd,
      CHICAGO_JUNE_2.dayStart,
      CHICAGO_JUNE_2.dayStart,
    ])
  })

  it('returns an overnight event that started the previous evening', async () => {
    const startAt = new Date('2026-06-02T03:00:00.000Z') // June 1, 22:00 in Chicago
    const endAt = new Date('2026-06-02T07:00:00.000Z') // June 2, 02:00 in Chicago
    selectRows = [{ id: 'night', title: 'Shift', startAt, endAt, fixed: true, allDay: false }]
    const result = await getEventsForDay(CHICAGO_JUNE_2)
    expect(result).toEqual([
      {
        id: 'night',
        title: 'Shift',
        start: startAt.toISOString(),
        end: endAt.toISOString(),
        fixed: true,
        allDay: false,
      },
    ])
  })

  it('maps id/title/start/end, falling back end to start when endAt is null', async () => {
    const startAt = new Date('2026-06-02T14:00:00.000Z')
    const endAt = new Date('2026-06-02T15:30:00.000Z')
    selectRows = [
      { id: 'withEnd', title: 'A', startAt, endAt, fixed: false, allDay: false },
      { id: 'noEnd', title: 'B', startAt, endAt: null, fixed: false, allDay: false },
    ]
    const result = await getEventsForDay(CHICAGO_JUNE_2)
    expect(result).toEqual([
      {
        id: 'withEnd',
        title: 'A',
        start: startAt.toISOString(),
        end: endAt.toISOString(),
        fixed: false,
        allDay: false,
      },
      {
        id: 'noEnd',
        title: 'B',
        start: startAt.toISOString(),
        end: startAt.toISOString(),
        fixed: false,
        allDay: false,
      },
    ])
  })

  it('excludes rows without a startAt', async () => {
    selectRows = [
      { id: 'untimed', title: 'Untimed', startAt: null, endAt: null },
      {
        id: 'timed',
        title: 'Timed',
        startAt: new Date('2026-06-02T14:00:00.000Z'),
        endAt: null,
        fixed: false,
        allDay: false,
      },
    ]
    const result = await getEventsForDay(CHICAGO_JUNE_2)
    expect(result.map((e) => e.id)).toEqual(['timed'])
  })

  it('returns the fixed and allDay flags of each row (cybond-specs#9)', async () => {
    const startAt = new Date('2026-06-02T14:00:00.000Z')
    selectRows = [
      { id: 'work', title: 'Work', startAt, endAt: null, fixed: true, allDay: false },
      { id: 'trip', title: 'Trip', startAt, endAt: null, fixed: true, allDay: true },
      { id: 'free', title: 'Free', startAt, endAt: null, fixed: false, allDay: false },
    ]
    const result = await getEventsForDay(CHICAGO_JUNE_2)
    expect(result.map((e) => [e.id, e.fixed, e.allDay])).toEqual([
      ['work', true, false],
      ['trip', true, true],
      ['free', false, false],
    ])
  })
})
