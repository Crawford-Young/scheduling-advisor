import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockInsertReturning }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockInsertValues }))

const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({ db: { insert: mockInsert, select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
  events: { id: 'events.id', userId: 'events.userId' },
  calendarPrefs: {
    userId: 'calendarPrefs.userId',
    defaultVisibility: 'calendarPrefs.defaultVisibility',
    shareDetailsByDefault: 'calendarPrefs.shareDetailsByDefault',
  },
}))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
}))

import { createEvents } from '@/server/actions/chat-mutations'
import { revalidatePath } from 'next/cache'
import { events } from '@/db/schema'

function insertedRow(id: string): Record<string, unknown> {
  return {
    id,
    userId: 'user-123',
    seriesId: null,
    title: id,
    startAt: new Date('2026-06-03T12:00:00.000Z'),
    endAt: new Date('2026-06-03T13:00:00.000Z'),
    status: 'pending',
  }
}

describe('module export shape', () => {
  it('every export from chat-mutations is a function (use server contract)', async () => {
    const mod = await import('@/server/actions/chat-mutations')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('createEvents (mass tool)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInsertReturning.mockResolvedValue([insertedRow('e1')])
    // The default-visibility lookup (cybond-specs#8) finds no prefs row.
    mockSelect.mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
    })
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await createEvents({ events: [{ title: 'A' }] })

    expect(result).toEqual({ error: 'Unauthorized' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    const result = await createEvents({ events: [{ title: 'A' }] })

    expect(result).toEqual({ error: 'Too many requests' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('fails OPEN when the rate limiter is unreachable: reports it and still writes', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const result = await createEvents({ events: [{ title: 'A' }] })

    expect(result).toHaveProperty('data')
    expect(mockInsert).toHaveBeenCalledTimes(1)

    expect(reported).toHaveBeenCalledTimes(1)
    reported.mockRestore()
  })

  it('rejects an empty batch and does not insert', async () => {
    const result = await createEvents({ events: [] })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('rejects a batch containing an invalid event and does not insert', async () => {
    const result = await createEvents({ events: [{ title: 'ok' }, { title: '' }] })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('rejects a batch containing an item with endAt before startAt — refine survives z.array (A9 hardening)', async () => {
    const result = await createEvents({
      events: [
        {
          title: 'Bad time',
          startAt: '2026-06-01T19:00:00.000Z',
          endAt: '2026-06-01T18:00:00.000Z',
        },
      ],
    })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('inserts N independent event rows in one call (no series/group linkage)', async () => {
    const inserted = [insertedRow('e1'), insertedRow('e2'), insertedRow('e3')]
    mockInsertReturning.mockResolvedValueOnce(inserted)

    const result = await createEvents({
      events: [
        {
          title: 'Mon run',
          startAt: '2026-06-01T07:00:00.000Z',
          endAt: '2026-06-01T07:30:00.000Z',
        },
        {
          title: 'Wed run',
          startAt: '2026-06-03T07:00:00.000Z',
          endAt: '2026-06-03T07:30:00.000Z',
        },
        {
          title: 'Fri run',
          startAt: '2026-06-05T07:00:00.000Z',
          endAt: '2026-06-05T07:30:00.000Z',
        },
      ],
    })

    expect(mockInsert).toHaveBeenCalledWith(events)
    const valuesArg = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(valuesArg).toHaveLength(3)
    for (const row of valuesArg) {
      expect(row.userId).toBe('user-123')
      // Independent originals — no recurrence/group linkage of any kind.
      expect(row).not.toHaveProperty('recurrenceGroupId')
      expect(row).not.toHaveProperty('recurrence')
    }
    expect(valuesArg[0]!.startAt).toEqual(new Date('2026-06-01T07:00:00.000Z'))
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(result).toEqual({ data: inserted })
  })

  it('carries per-row habit tracking while keeping rows independent', async () => {
    await createEvents({
      events: [{ title: 'Gym A', tracked: true, weeklyTarget: 2 }, { title: 'Lunch' }],
    })

    const valuesArg = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(valuesArg[0]).toMatchObject({ tracked: true, weeklyTarget: 2 })
    expect(valuesArg[1]).toMatchObject({ tracked: false, weeklyTarget: null })
  })

  it('carries per-row fixed, defaulting to false (cybond-specs#9)', async () => {
    await createEvents({ events: [{ title: 'Work', fixed: true }, { title: 'Lunch' }] })

    const valuesArg = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(valuesArg[0]).toMatchObject({ fixed: true })
    expect(valuesArg[1]).toMatchObject({ fixed: false })
  })

  it('carries per-row remindMinutesBefore, null when none is sent (cybond-specs#5)', async () => {
    await createEvents({
      events: [{ title: 'Gym', remindMinutesBefore: 10 }, { title: 'Lunch' }],
    })

    const valuesArg = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(valuesArg[0]).toMatchObject({ remindMinutesBefore: 10 })
    expect(valuesArg[1]).toMatchObject({ remindMinutesBefore: null })
  })

  it('writes each row its own validated details, an empty list when none is sent', async () => {
    const note = { id: 'n1', kind: 'note', text: 'Bring water' }
    await createEvents({ events: [{ title: 'Swim', details: [note] }, { title: 'Lunch' }] })

    const valuesArg = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    // A block written without a `shared` key is stored hidden (cybond-specs#8).
    expect(valuesArg[0]!.details).toEqual([{ ...note, shared: false }])
    expect(valuesArg[1]!.details).toEqual([])
  })

  it('drops a mark sent on a plan item: these events are in no series', async () => {
    const item = { id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }
    const block = (stored: unknown) => ({
      id: 'x1',
      kind: 'exercise',
      shared: false,
      plan: { routes: [{ id: 'main', name: 'Main', items: [stored] }] },
    })

    const result = await createEvents({
      events: [{ title: 'Legs', details: [block({ ...item, edited: true })] }],
    })

    expect(result).not.toHaveProperty('error')
    const valuesArg = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(valuesArg[0]!.details).toStrictEqual([block(item)])
  })

  it('rejects the whole batch when one details list is invalid, inserting nothing', async () => {
    const result = await createEvents({
      events: [
        { title: 'Swim', details: [{ id: 'n1', kind: 'note', text: 'ok' }] },
        { title: 'Read', details: [{ id: 'l1', kind: 'link', label: 'x', url: 'http://a.b' }] },
      ],
    })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('never reads or writes an activity link (activities retired, migration 0028)', async () => {
    await createEvents({ events: [{ title: 'Gym A', activityId: crypto.randomUUID() }] })

    // The only read is the sharing-defaults prefs lookup (cybond-specs#8).
    expect(mockSelect).toHaveBeenCalledTimes(1)
    expect(Object.keys(mockSelect.mock.calls[0]![0] as object).sort()).toEqual([
      'defaultVisibility',
      'shareDetailsByDefault',
    ])
    const valuesArg = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(valuesArg[0]).not.toHaveProperty('activityId')
  })
})

// CI and the server run in UTC, which would hide a start read in the server's
// own zone. Pinned to a zone with daylight saving, an instant must still be
// stored as sent, on both sides of the change, and a start with no zone of its
// own is refused rather than read in the server's.
describe('createEvents in a server zone other than UTC', () => {
  const SERVER_ZONE = 'America/New_York'
  /** 09:00 in New York in summer (EDT, UTC-4) and in winter (EST, UTC-5). */
  const SUMMER_NINE = '2031-06-10T13:00:00.000Z'
  const WINTER_NINE = '2031-12-09T14:00:00.000Z'
  const NINE_AM = 9

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('TZ', SERVER_ZONE)
    mockInsertReturning.mockResolvedValue([insertedRow('e1')])
    mockSelect.mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('stores each instant as sent, across daylight saving', async () => {
    // The pin took: the process now reads these instants as 09:00 local.
    expect(new Date(SUMMER_NINE).getHours()).toBe(NINE_AM)
    expect(new Date(WINTER_NINE).getHours()).toBe(NINE_AM)

    await createEvents({
      events: [
        { title: 'Summer standup', startAt: SUMMER_NINE, endAt: '2031-06-10T13:30:00.000Z' },
        { title: 'Winter standup', startAt: WINTER_NINE, endAt: '2031-12-09T14:30:00.000Z' },
      ],
    })

    const valuesArg = mockInsertValues.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect((valuesArg[0]!.startAt as Date).toISOString()).toBe(SUMMER_NINE)
    expect((valuesArg[0]!.endAt as Date).toISOString()).toBe('2031-06-10T13:30:00.000Z')
    expect((valuesArg[1]!.startAt as Date).toISOString()).toBe(WINTER_NINE)
    expect((valuesArg[1]!.endAt as Date).toISOString()).toBe('2031-12-09T14:30:00.000Z')
  })

  it('refuses a start with no zone, so the server zone never reads it', async () => {
    const result = await createEvents({
      events: [{ title: 'Standup', startAt: '2031-06-10T09:00:00' }],
    })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })
})
