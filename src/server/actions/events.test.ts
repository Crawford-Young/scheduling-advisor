import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    returning: mockInsertReturning,
    onConflictDoNothing: () => ({ returning: mockInsertReturning }),
  }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockInsertValues }))

const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockSelectLimit }))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockUpdateReturning }),
)
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

const mockDeleteReturning = vi.hoisted(() => vi.fn())
const mockDeleteWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockDeleteReturning }),
)
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockDeleteWhere }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))

vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

vi.mock('@/db', () => ({
  db: { insert: mockInsert, select: mockSelect, update: mockUpdate, delete: mockDelete },
}))

vi.mock('@/server/series-stamp', () => ({ SERIES_STAMP: 'series stamp' }))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
  events: {
    id: 'events.id',
    userId: 'events.userId',
  },
  calendarPrefs: {
    userId: 'calendarPrefs.userId',
    defaultVisibility: 'calendarPrefs.defaultVisibility',
  },
}))

vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  sql: Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
      op: 'sql',
      text: strings.join('?'),
      values,
    })),
    { join: vi.fn((parts: unknown[]) => ({ op: 'join', parts })) },
  ),
}))

import { createEvent, updateEvent, deleteEvent } from '@/server/actions/events'
import { revalidatePath } from 'next/cache'
import { events, calendarPrefs } from '@/db/schema'
import { eq } from 'drizzle-orm'

const VALID_ID = '550e8400-e29b-41d4-a716-446655440000'

function eventRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: VALID_ID,
    userId: 'user-123',
    seriesId: null,
    title: 'Standalone lunch',
    description: null,
    location: null,
    startAt: new Date('2026-01-05T18:00:00.000Z'),
    endAt: new Date('2026-01-05T19:00:00.000Z'),
    allDay: false,
    status: 'pending',
    fixed: false,
    color: null,
    visibility: 'private',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

describe('module export shape', () => {
  it('every export from events is a function (use server contract)', async () => {
    const mod = await import('@/server/actions/events')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('createEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInsertReturning.mockResolvedValue([eventRow()])
    // Default: the visibility cascade finds no prefs row.
    mockSelectLimit.mockResolvedValue([])
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await createEvent({ title: 'Lunch' })

    expect(result).toEqual({ error: 'Unauthorized' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    const result = await createEvent({ title: 'Lunch' })

    expect(result).toEqual({ error: 'Too many requests' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('fails OPEN when the rate limiter is unreachable: reports it and still writes', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const result = await createEvent({ title: 'Lunch' })

    expect(result).toHaveProperty('data')
    expect(mockInsert).toHaveBeenCalledTimes(1)

    expect(reported).toHaveBeenCalledTimes(1)
    reported.mockRestore()
  })

  it('inserts fixed from the payload, defaulting to false', async () => {
    await createEvent({ title: 'Work', fixed: true })
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ fixed: true }))

    await createEvent({ title: 'Lunch' })
    expect(mockInsertValues).toHaveBeenLastCalledWith(expect.objectContaining({ fixed: false }))
  })

  it('inserts the reminder lead time from the payload, defaulting to none', async () => {
    await createEvent({ title: 'Run', remindMinutesBefore: 30 })
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ remindMinutesBefore: 30 }),
    )

    await createEvent({ title: 'Lunch' })
    expect(mockInsertValues).toHaveBeenLastCalledWith(
      expect.objectContaining({ remindMinutesBefore: null }),
    )
  })

  it('rejects invalid input and does not insert', async () => {
    const result = await createEvent({ title: '' })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('rejects endAt before startAt and does not insert', async () => {
    const result = await createEvent({
      title: 'Backwards',
      startAt: '2026-07-20T19:00:00.000Z',
      endAt: '2026-07-20T18:00:00.000Z',
    })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('validates and inserts an untracked standalone event (no server-side seeding)', async () => {
    const inserted = eventRow({ id: 'evt-new' })
    mockInsertReturning.mockResolvedValueOnce([inserted])

    const result = await createEvent({ title: 'Lunch' })

    expect(mockInsert).toHaveBeenCalledWith(events)
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-123',
        title: 'Lunch',
        tracked: false,
        weeklyTarget: null,
      }),
    )
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.not.objectContaining({ activityId: expect.anything() }),
    )
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(result).toEqual({ data: inserted })
  })

  it('reads only the visibility cascade — no activity lookup remains (migration 0028)', async () => {
    await createEvent({ title: 'Lunch', activityId: VALID_ID })

    expect(mockSelectFrom).toHaveBeenCalledTimes(1)
    expect(mockSelectFrom).toHaveBeenCalledWith(calendarPrefs)
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.not.objectContaining({ activityId: expect.anything() }),
    )
  })

  it('writes the details list, and an empty list when the payload omits it', async () => {
    const details = [{ id: 'n1', kind: 'note', text: 'Bring the form', shared: false }]
    await createEvent({ title: 'Visit', details })

    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ details }))

    await createEvent({ title: 'Lunch' })

    expect(mockInsertValues).toHaveBeenLastCalledWith(expect.objectContaining({ details: [] }))
  })

  it('rejects an invalid details list without inserting', async () => {
    const result = await createEvent({ title: 'Visit', details: [{ id: 'x', kind: 'mystery' }] })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('passes tracked and weeklyTarget through on a standalone event insert', async () => {
    await createEvent({ title: 'Long run', tracked: true, weeklyTarget: 1 })

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ tracked: true, weeklyTarget: 1 }),
    )
  })

  it('validates and inserts an event with all optional fields provided', async () => {
    const inserted = eventRow({ id: 'evt-full' })
    mockInsertReturning.mockResolvedValueOnce([inserted])

    const fullInput = {
      title: 'Full event',
      tracked: true,
      weeklyTarget: 4,
      startAt: '2026-02-01T10:00:00.000Z',
      endAt: '2026-02-01T11:00:00.000Z',
      allDay: true,
      color: 'blue',
      location: 'Loc',
      description: 'Desc',
    }

    const result = await createEvent(fullInput)

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        tracked: true,
        weeklyTarget: 4,
        startAt: new Date('2026-02-01T10:00:00.000Z'),
        endAt: new Date('2026-02-01T11:00:00.000Z'),
        allDay: true,
        color: 'blue',
        location: 'Loc',
        description: 'Desc',
      }),
    )
    expect(result).toEqual({ data: inserted })
  })

  it('returns Insert failed when the insert yields no row', async () => {
    mockInsertReturning.mockResolvedValueOnce([])

    const result = await createEvent({ title: 'Lunch' })

    expect(result).toEqual({ error: 'Insert failed' })
  })

  describe('visibility cascade (V3)', () => {
    it('uses the explicit visibility and detail flags when all are provided, skipping the prefs lookup', async () => {
      const result = await createEvent({
        title: 'Lunch',
        visibility: 'public',
        locationVisible: false,
        descriptionVisible: false,
      })

      expect(mockSelect).not.toHaveBeenCalled()
      expect(mockInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: 'public' }),
      )
      expect(result).toEqual({ data: eventRow() })
    })

    it('falls back to calendarPrefs.defaultVisibility when visibility is omitted', async () => {
      mockSelectLimit.mockResolvedValueOnce([{ defaultVisibility: 'public' }])

      await createEvent({ title: 'Lunch' })

      expect(mockSelectFrom).toHaveBeenCalledWith(calendarPrefs)
      expect(mockInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: 'public' }),
      )
    })

    it('defaults to private when the caller has no calendarPrefs row', async () => {
      mockSelectLimit.mockResolvedValueOnce([])

      await createEvent({ title: 'Lunch' })

      expect(mockInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: 'private' }),
      )
    })
  })
})

describe('updateEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // The only select() call is the current-row fetch (fetch-merge-revalidate).
    mockSelectLimit.mockResolvedValue([eventRow()])
    mockUpdateReturning.mockResolvedValue([eventRow()])
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await updateEvent({ id: VALID_ID, title: 'New' })

    expect(result).toEqual({ error: 'Unauthorized' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    const result = await updateEvent({ id: VALID_ID, title: 'New' })

    expect(result).toEqual({ error: 'Too many requests' })
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('rejects invalid input (bad uuid) before touching the db', async () => {
    const result = await updateEvent({ id: 'not-a-uuid' })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('updates only the provided field, leaving the rest unset', async () => {
    const result = await updateEvent({ id: VALID_ID, title: 'New title' })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'New title', updatedAt: expect.any(Date) }),
    )
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.not.objectContaining({ status: expect.anything() }),
    )
    expect(result).toEqual({ data: eventRow() })
  })

  it('updates status independently — any field including status/fixed, no grouped-edit guard', async () => {
    mockUpdateReturning.mockResolvedValueOnce([eventRow({ status: 'completed' })])

    const result = await updateEvent({ id: VALID_ID, status: 'completed' })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }))
    expect(result).toEqual({ data: eventRow({ status: 'completed' }) })
  })

  it('updates fixed independently', async () => {
    mockUpdateReturning.mockResolvedValueOnce([eventRow({ fixed: true })])

    const result = await updateEvent({ id: VALID_ID, fixed: true })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ fixed: true }))
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.not.objectContaining({ locked: true }))
    expect(result).toEqual({ data: eventRow({ fixed: true }) })
  })

  describe('fixed guard (cybond-specs#9)', () => {
    const FIXED_ERROR = { error: 'This event is fixed' }

    beforeEach(() => {
      mockSelectLimit.mockResolvedValue([eventRow({ fixed: true })])
    })

    it.each([
      ['startAt', { startAt: '2026-01-05T19:00:00.000Z', endAt: '2026-01-05T20:00:00.000Z' }],
      ['endAt', { endAt: '2026-01-05T19:30:00.000Z' }],
      ['allDay', { allDay: true }],
      ['startAt cleared', { startAt: null }],
    ])('refuses a %s change on a fixed row and writes nothing', async (_name, change) => {
      const result = await updateEvent({ id: VALID_ID, ...change })

      expect(result).toEqual(FIXED_ERROR)
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('allows the time change when the same call sets fixed:false, in one write', async () => {
      mockUpdateReturning.mockResolvedValueOnce([eventRow({ fixed: false })])

      const result = await updateEvent({
        id: VALID_ID,
        startAt: '2026-01-05T19:00:00.000Z',
        endAt: '2026-01-05T20:00:00.000Z',
        fixed: false,
      })

      expect(result).toHaveProperty('data')
      expect(mockUpdate).toHaveBeenCalledTimes(1)
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({
          startAt: new Date('2026-01-05T19:00:00.000Z'),
          endAt: new Date('2026-01-05T20:00:00.000Z'),
          fixed: false,
        }),
      )
    })

    it('still refuses a time change when the same call sets fixed:true', async () => {
      const result = await updateEvent({
        id: VALID_ID,
        endAt: '2026-01-05T19:30:00.000Z',
        fixed: true,
      })

      expect(result).toEqual(FIXED_ERROR)
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('allows non-time edits on a fixed row', async () => {
      mockUpdateReturning.mockResolvedValueOnce([eventRow({ fixed: true, title: 'Renamed' })])

      const result = await updateEvent({
        id: VALID_ID,
        title: 'Renamed',
        location: 'Office',
        color: 'blue',
        status: 'completed',
      })

      expect(result).toHaveProperty('data')
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Renamed', location: 'Office' }),
      )
    })

    // #257: Cy's update carries `fixed = false` in its WHERE; the app's passes
    // no option, so its UPDATE binds the id and the owner alone.
    it('the UPDATE binds only the id and the owner: no fixed condition from Cy’s path', async () => {
      mockUpdateReturning.mockResolvedValueOnce([eventRow({ fixed: true, title: 'Renamed' })])

      await updateEvent({ id: VALID_ID, title: 'Renamed' })

      expect(mockUpdateWhere).toHaveBeenCalledWith({
        op: 'and',
        args: [
          { op: 'eq', col: 'events.id', val: VALID_ID },
          { op: 'eq', col: 'events.userId', val: 'user-123' },
        ],
      })
    })

    it('treats a time value equal to the stored one as no change', async () => {
      const result = await updateEvent({
        id: VALID_ID,
        title: 'Same time',
        startAt: '2026-01-05T18:00:00.000Z',
        endAt: '2026-01-05T19:00:00.000Z',
        allDay: false,
      })

      expect(result).toHaveProperty('data')
      expect(mockUpdate).toHaveBeenCalledTimes(1)
    })

    it('does not guard a non-fixed row', async () => {
      mockSelectLimit.mockResolvedValue([eventRow({ fixed: false })])

      const result = await updateEvent({ id: VALID_ID, endAt: '2026-01-05T19:30:00.000Z' })

      expect(result).toHaveProperty('data')
    })
  })

  it('updates every optional field when all are provided', async () => {
    const fullEdit = {
      id: VALID_ID,
      title: 'Full edit',
      tracked: true,
      weeklyTarget: 2,
      description: 'Desc',
      location: 'Loc',
      startAt: '2026-02-01T10:00:00.000Z',
      endAt: '2026-02-01T11:00:00.000Z',
      allDay: true,
      color: 'blue',
      status: 'completed' as const,
      fixed: true,
      visibility: 'busy' as const,
    }
    mockUpdateReturning.mockResolvedValueOnce([eventRow(fullEdit)])

    const result = await updateEvent(fullEdit)

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Full edit',
        tracked: true,
        weeklyTarget: 2,
        description: 'Desc',
        location: 'Loc',
        startAt: new Date('2026-02-01T10:00:00.000Z'),
        endAt: new Date('2026-02-01T11:00:00.000Z'),
        allDay: true,
        color: 'blue',
        status: 'completed',
        fixed: true,
        visibility: 'busy',
      }),
    )
    expect(result).toEqual({ data: eventRow(fullEdit) })
  })

  it('updates visibility independently (V3)', async () => {
    mockUpdateReturning.mockResolvedValueOnce([eventRow({ visibility: 'public' })])

    const result = await updateEvent({ id: VALID_ID, visibility: 'public' })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'public' }))
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.not.objectContaining({ status: expect.anything() }),
    )
    expect(result).toEqual({ data: eventRow({ visibility: 'public' }) })
  })

  it('clears startAt to null when explicitly set to null', async () => {
    await updateEvent({ id: VALID_ID, startAt: null })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ startAt: null }))
  })

  it('converts a provided startAt ISO string to a Date and allows clearing endAt to null', async () => {
    await updateEvent({
      id: VALID_ID,
      startAt: '2026-02-01T10:00:00.000Z',
      endAt: null,
    })

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        startAt: new Date('2026-02-01T10:00:00.000Z'),
        endAt: null,
      }),
    )
  })

  it('two-event fixture: updating one event leaves its sibling untouched (WFH-Friday case)', async () => {
    // Two independent originals (e.g. a WFH pattern's Mon + Fri rows) — editing
    // Friday's row must never reference or write Monday's row. Events have no
    // grouped-edit machinery, unlike the legacy tasks series model.
    const mondayId = '770e8400-e29b-41d4-a716-446655440002'
    const fridayId = VALID_ID
    mockUpdateReturning.mockResolvedValueOnce([eventRow({ id: fridayId, title: 'WFH (early)' })])

    const result = await updateEvent({ id: fridayId, title: 'WFH (early)' })

    expect(vi.mocked(eq).mock.calls).toContainEqual([events.id, fridayId])
    expect(vi.mocked(eq).mock.calls.some((call) => call[1] === mondayId)).toBe(false)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ data: eventRow({ id: fridayId, title: 'WFH (early)' }) })
  })

  it('returns Not found when the row does not belong to the user', async () => {
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await updateEvent({ id: VALID_ID, title: 'New' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('returns Not found when the update touches no row (race: deleted between fetch and write)', async () => {
    mockSelectLimit.mockResolvedValueOnce([eventRow()])
    mockUpdateReturning.mockResolvedValueOnce([])

    const result = await updateEvent({ id: VALID_ID, title: 'New' })

    expect(result).toEqual({ error: 'Not found' })
  })

  it('merges over a current row with null startAt/endAt (unscheduled event) without a crash', async () => {
    mockSelectLimit.mockResolvedValueOnce([eventRow({ startAt: null, endAt: null })])
    mockUpdateReturning.mockResolvedValueOnce([
      eventRow({ startAt: null, endAt: null, title: 'Retitled' }),
    ])

    const result = await updateEvent({ id: VALID_ID, title: 'Retitled' })

    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ title: 'Retitled' }))
    expect(result).toEqual({ data: eventRow({ startAt: null, endAt: null, title: 'Retitled' }) })
  })

  describe('merge-then-validate (A9 hardening)', () => {
    it('rejects an endAt-only edit that would invert the stored startAt', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        eventRow({
          startAt: new Date('2026-01-05T19:00:00.000Z'),
          endAt: new Date('2026-01-05T20:00:00.000Z'),
        }),
      ])

      const result = await updateEvent({
        id: VALID_ID,
        endAt: '2026-01-05T18:00:00.000Z',
      })

      expect(result).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('rejects a startAt-only edit that would invert the stored endAt', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        eventRow({
          startAt: new Date('2026-01-05T18:00:00.000Z'),
          endAt: new Date('2026-01-05T19:00:00.000Z'),
        }),
      ])

      const result = await updateEvent({
        id: VALID_ID,
        startAt: '2026-01-05T20:00:00.000Z',
      })

      expect(result).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('accepts an endAt-only edit that stays after the stored startAt', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        eventRow({
          startAt: new Date('2026-01-05T18:00:00.000Z'),
          endAt: new Date('2026-01-05T19:00:00.000Z'),
        }),
      ])
      mockUpdateReturning.mockResolvedValueOnce([
        eventRow({ endAt: new Date('2026-01-05T21:00:00.000Z') }),
      ])

      const result = await updateEvent({
        id: VALID_ID,
        endAt: '2026-01-05T21:00:00.000Z',
      })

      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ endAt: new Date('2026-01-05T21:00:00.000Z') }),
      )
      expect(result).toEqual({ data: eventRow({ endAt: new Date('2026-01-05T21:00:00.000Z') }) })
    })
  })

  describe('habit tracking', () => {
    it('switches tracking off and clears the weekly target', async () => {
      await updateEvent({ id: VALID_ID, tracked: false, weeklyTarget: null })

      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ tracked: false, weeklyTarget: null }),
      )
    })

    it('leaves tracking untouched when the payload omits it', async () => {
      await updateEvent({ id: VALID_ID, title: 'Retitled' })

      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.not.objectContaining({ tracked: expect.anything() }),
      )
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.not.objectContaining({ weeklyTarget: expect.anything() }),
      )
    })

    it('revalidates the events page', async () => {
      await updateEvent({ id: VALID_ID, tracked: true })

      expect(revalidatePath).toHaveBeenCalledWith('/events')
      expect(revalidatePath).not.toHaveBeenCalledWith('/habits')
    })
  })

  describe('reminders (cybond-specs#5)', () => {
    const SENT = new Date('2026-01-05T17:30:00.000Z')

    function setOf(): Record<string, unknown> {
      return mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    }

    it('writes the lead time when provided, null included', async () => {
      await updateEvent({ id: VALID_ID, remindMinutesBefore: 10 })
      expect(setOf()).toMatchObject({ remindMinutesBefore: 10 })

      mockUpdateSet.mockClear()
      await updateEvent({ id: VALID_ID, remindMinutesBefore: null })
      expect(setOf()).toMatchObject({ remindMinutesBefore: null })
    })

    it('leaves the lead time and the sent stamp alone when the payload omits them', async () => {
      mockSelectLimit.mockResolvedValue([
        eventRow({ remindMinutesBefore: 10, reminderSentAt: SENT }),
      ])
      await updateEvent({ id: VALID_ID, title: 'Renamed' })

      expect('remindMinutesBefore' in setOf()).toBe(false)
      expect('reminderSentAt' in setOf()).toBe(false)
    })

    it('clears the sent stamp when the start moves, so the moved event reminds again', async () => {
      mockSelectLimit.mockResolvedValue([
        eventRow({ remindMinutesBefore: 10, reminderSentAt: SENT }),
      ])
      await updateEvent({
        id: VALID_ID,
        startAt: '2026-01-06T18:00:00.000Z',
        endAt: '2026-01-06T19:00:00.000Z',
      })

      expect(setOf()).toMatchObject({ reminderSentAt: null })
    })

    it.each([
      ['a session of a series', '550e8400-e29b-41d4-a716-446655440099', 19, true],
      ['one whose start is sent unchanged', '550e8400-e29b-41d4-a716-446655440099', 18, false],
      ['an event of no series', null, 19, false],
    ])('for %s, stores where it began: %#', async (_, seriesId, hour, stores) => {
      mockSelectLimit.mockResolvedValue([eventRow({ seriesId })])
      await updateEvent({
        id: VALID_ID,
        startAt: `2026-01-05T${hour}:00:00.000Z`,
        endAt: '2026-01-05T20:00:00.000Z',
      })

      expect('movedFromAt' in setOf()).toBe(stores)
    })

    it('keeps the sent stamp when the start is resent unchanged (an end-only resize)', async () => {
      mockSelectLimit.mockResolvedValue([
        eventRow({ remindMinutesBefore: 10, reminderSentAt: SENT }),
      ])
      await updateEvent({
        id: VALID_ID,
        startAt: '2026-01-05T18:00:00.000Z',
        endAt: '2026-01-05T19:30:00.000Z',
      })

      expect('reminderSentAt' in setOf()).toBe(false)
    })

    it('clears the sent stamp when the lead time changes', async () => {
      mockSelectLimit.mockResolvedValue([
        eventRow({ remindMinutesBefore: 10, reminderSentAt: SENT }),
      ])
      await updateEvent({ id: VALID_ID, remindMinutesBefore: 60 })

      expect(setOf()).toMatchObject({ remindMinutesBefore: 60, reminderSentAt: null })
    })

    it('keeps the sent stamp when the lead time is resent unchanged', async () => {
      mockSelectLimit.mockResolvedValue([
        eventRow({ remindMinutesBefore: 10, reminderSentAt: SENT }),
      ])
      await updateEvent({ id: VALID_ID, remindMinutesBefore: 10 })

      expect('reminderSentAt' in setOf()).toBe(false)
    })

    it('rejects a lead time that is not offered before touching the database', async () => {
      const result = await updateEvent({ id: VALID_ID, remindMinutesBefore: 5 })

      expect(result).toHaveProperty('error')
      expect(mockSelect).not.toHaveBeenCalled()
    })
  })

  describe('location / description visibility (cybond-specs#8)', () => {
    it('writes each flag that is provided', async () => {
      await updateEvent({ id: VALID_ID, locationVisible: true, descriptionVisible: false })

      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ locationVisible: true, descriptionVisible: false }),
      )
    })

    it('leaves both flags alone when the payload omits them', async () => {
      await updateEvent({ id: VALID_ID, title: 'Renamed' })

      const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect('locationVisible' in set).toBe(false)
      expect('descriptionVisible' in set).toBe(false)
    })
  })

  describe('details', () => {
    const DETAILS = [
      {
        id: 'c1',
        kind: 'checklist',
        label: 'Bring',
        items: [{ id: 'i1', text: 'ID', done: true }],
        shared: true,
      },
    ]

    it('writes a replacement details list', async () => {
      await updateEvent({ id: VALID_ID, details: DETAILS })

      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ details: DETAILS }))
    })

    describe('and the mark on an item set by hand', () => {
      const SERIES_ID = '880e8400-e29b-41d4-a716-446655440003'
      const plank = (holdSec: number) => ({
        id: 'plank',
        name: 'Plank',
        dose: { kind: 'hold', holds: 3, holdSec },
        cues: [],
      })
      const planOf = (...items: readonly unknown[]) => [
        {
          id: 'ex',
          kind: 'exercise',
          shared: false,
          plan: { routes: [{ id: 'main', name: 'Main', items }] },
        },
      ]
      const marked = (holdSec: number) => ({ ...plank(holdSec), edited: true })

      async function save(
        row: { readonly seriesId: string | null; readonly details: unknown },
        details: unknown,
      ): Promise<unknown> {
        mockSelectLimit.mockResolvedValueOnce([eventRow(row)])
        const result = await updateEvent({ id: VALID_ID, details })
        expect(result).not.toHaveProperty('error')
        return (mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>).details
      }

      it('marks a changed item of a session in a series', async () => {
        const written = await save({ seriesId: SERIES_ID, details: planOf(plank(30)) }, [
          ...planOf(plank(45)),
        ])

        // The plan is recorded as this session's own.
        expect(written).toStrictEqual([{ ...planOf(marked(45))[0], ownPlan: true }])
      })

      it('keeps the stored mark and drops a sent one when the item is the same', async () => {
        const kept = await save(
          { seriesId: SERIES_ID, details: planOf(marked(30)) },
          planOf(plank(30)),
        )
        expect(kept).toStrictEqual(planOf(marked(30)))

        mockUpdateSet.mockClear()
        const dropped = await save(
          { seriesId: SERIES_ID, details: planOf(plank(30)) },
          planOf(marked(30)),
        )
        expect(dropped).toStrictEqual(planOf(plank(30)))
      })

      it('never marks an event outside a series, whatever is stored or sent', async () => {
        const written = await save(
          { seriesId: null, details: planOf(marked(30)) },
          planOf(marked(45)),
        )

        expect(written).toStrictEqual(planOf(plank(45)))
      })
    })

    // What it comes to: `tests/integration/series-sharing-open-form.pg.test.ts`.
    it('works out the Shared of a block it does not name as changed in SQL', async () => {
      const [block] = DETAILS
      mockSelectLimit.mockResolvedValue([
        eventRow({ details: [{ ...block, label: 'Old', shared: false }] }),
      ])
      await updateEvent({ id: VALID_ID, details: DETAILS, detailsSharedChanged: [] })

      const written = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
      expect(written.details).toMatchObject({ op: 'sql' })
      expect(written).not.toHaveProperty('detailsSharedChanged')

      await updateEvent({ id: VALID_ID, details: DETAILS, detailsSharedChanged: ['c1'] })
      expect(mockUpdateSet).toHaveBeenLastCalledWith(expect.objectContaining({ details: DETAILS }))
    })

    it('clears the list when given an empty one', async () => {
      await updateEvent({ id: VALID_ID, details: [] })

      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ details: [] }))
    })

    it('leaves details untouched when the payload omits them', async () => {
      await updateEvent({ id: VALID_ID, title: 'Retitled' })

      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.not.objectContaining({ details: expect.anything() }),
      )
    })

    it('rejects an invalid list before touching the database', async () => {
      const result = await updateEvent({
        id: VALID_ID,
        details: [{ id: 'l1', kind: 'link', label: 'Site', url: 'javascript:alert(1)' }],
      })

      expect(result).toHaveProperty('error')
      expect(mockSelect).not.toHaveBeenCalled()
      expect(mockUpdate).not.toHaveBeenCalled()
    })
  })
})

describe('deleteEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDeleteReturning.mockResolvedValue([{ id: VALID_ID }])
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await deleteEvent({ id: VALID_ID })

    expect(result).toEqual({ error: 'Unauthorized' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    const result = await deleteEvent({ id: VALID_ID })

    expect(result).toEqual({ error: 'Too many requests' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('rejects invalid input', async () => {
    const result = await deleteEvent({ id: 'not-a-uuid' })

    expect(result).toHaveProperty('error')
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('deletes only the target event and revalidates', async () => {
    const result = await deleteEvent({ id: VALID_ID })

    expect(mockDelete).toHaveBeenCalledWith(events)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(result).toEqual({ data: { success: true } })
  })

  it('returns Not found when the event does not belong to the user', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])

    const result = await deleteEvent({ id: VALID_ID })

    expect(result).toEqual({ error: 'Not found' })
  })

  // #257: Cy's delete refuses a goal's done event (and a fixed one) in the
  // statement's own WHERE. The app's delete passes no option, so the person
  // can still delete either here: the DELETE binds the id and the owner alone.
  it("deletes a goal's done event or a fixed one: the DELETE binds only the id and the owner", async () => {
    const result = await deleteEvent({ id: VALID_ID })

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.id', val: VALID_ID },
        { op: 'eq', col: 'events.userId', val: 'user-123' },
      ],
    })
    expect(mockSelect).not.toHaveBeenCalled()
  })
})
