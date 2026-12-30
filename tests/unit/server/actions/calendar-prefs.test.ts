import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockReturningUpsert = vi.hoisted(() =>
  vi
    .fn()
    .mockResolvedValue([
      { id: 'cp-1', workingHoursStart: 8, workingHoursEnd: 18, maxDailyTaskMinutes: 120 },
    ]),
)
const mockOnConflictDoUpdate = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockReturningUpsert }),
)
const mockValuesInsert = vi.hoisted(() =>
  vi.fn().mockReturnValue({ onConflictDoUpdate: mockOnConflictDoUpdate }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockValuesInsert }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))

vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))

vi.mock('@/db', () => ({ db: { insert: mockInsert } }))
vi.mock('@/db/schema', () => ({ calendarPrefs: { userId: 'calendarPrefs.userId' } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

import {
  upsertCalendarPrefs,
  saveCalendarPrefs,
  setRemindersEnabled,
  setSharingDefaults,
} from '@/server/actions/calendar-prefs'
import { DEFAULT_SLEEP_MINUTES, DEFAULT_WAKE_MINUTES } from '@/lib/calendar-windows'
import { ratelimit } from '@/lib/redis'
import { reportError } from '@/lib/report-error'
import { revalidatePath } from 'next/cache'

describe('upsertCalendarPrefs', () => {
  beforeEach(() => vi.clearAllMocks())

  it('upserts calendar prefs with valid input', async () => {
    const result = await upsertCalendarPrefs({
      workingHoursStart: 8,
      workingHoursEnd: 18,
      maxDailyTaskMinutes: 120,
    })
    expect(result).toMatchObject({ data: { workingHoursStart: 8 } })
  })

  it('returns error when end not after start', async () => {
    const result = await upsertCalendarPrefs({
      workingHoursStart: 18,
      workingHoursEnd: 8,
      maxDailyTaskMinutes: 120,
    })
    expect(result).toHaveProperty('error')
  })

  it('returns error for out-of-range values', async () => {
    const result = await upsertCalendarPrefs({
      workingHoursStart: -1,
      workingHoursEnd: 18,
      maxDailyTaskMinutes: 120,
    })
    expect(result).toHaveProperty('error')
  })

  it('returns error when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const result = await upsertCalendarPrefs({
      workingHoursStart: 8,
      workingHoursEnd: 18,
      maxDailyTaskMinutes: 120,
    })
    expect(result).toMatchObject({ error: 'Unauthorized' })
  })
})

describe('saveCalendarPrefs', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns error when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const result = await saveCalendarPrefs({ workingHoursStart: 7, workingHoursEnd: 23 })
    expect(result).toMatchObject({ error: 'Unauthorized' })
  })

  it('inserts wake/sleep window with valid input', async () => {
    const result = await saveCalendarPrefs({ workingHoursStart: 7, workingHoursEnd: 23 })
    expect(result).toMatchObject({ data: expect.anything() })
    expect(mockInsert).toHaveBeenCalledWith(expect.anything())
    expect(mockValuesInsert).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-123', workingHoursStart: 7, workingHoursEnd: 23 }),
    )
  })

  it('returns error when end is not after start', async () => {
    const result = await saveCalendarPrefs({ workingHoursStart: 23, workingHoursEnd: 7 })
    expect(result).toHaveProperty('error')
  })

  it('persists dayOverrides, use24h and ttlDays when provided', async () => {
    const dayOverrides = { '0': { wake: 360, sleep: 1320 } }
    const result = await saveCalendarPrefs({
      workingHoursStart: 420,
      workingHoursEnd: 1380,
      dayOverrides,
      use24h: true,
      ttlDays: 30,
    })
    expect(result).toMatchObject({ data: expect.anything() })
    expect(mockValuesInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-123',
        workingHoursStart: 420,
        workingHoursEnd: 1380,
        dayOverrides,
        use24h: true,
        ttlDays: 30,
      }),
    )
    expect(mockOnConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        set: expect.objectContaining({
          workingHoursStart: 420,
          workingHoursEnd: 1380,
          dayOverrides,
          use24h: true,
          ttlDays: 30,
          updatedAt: expect.any(Date),
        }),
      }),
    )
  })

  it('persists an explicit null ttlDays (TTL disabled)', async () => {
    await saveCalendarPrefs({ workingHoursStart: 420, workingHoursEnd: 1380, ttlDays: null })

    const valuesArg = mockValuesInsert.mock.calls[0]![0] as Record<string, unknown>
    expect('ttlDays' in valuesArg).toBe(true)
    expect(valuesArg.ttlDays).toBeNull()

    const setArg = mockOnConflictDoUpdate.mock.calls[0]![0].set as Record<string, unknown>
    expect('ttlDays' in setArg).toBe(true)
    expect(setArg.ttlDays).toBeNull()
  })

  it('does not include dayOverrides, use24h, ttlDays or defaultVisibility when omitted (back-compat)', async () => {
    await saveCalendarPrefs({ workingHoursStart: 420, workingHoursEnd: 1380 })

    const valuesArg = mockValuesInsert.mock.calls[0]![0] as Record<string, unknown>
    expect('dayOverrides' in valuesArg).toBe(false)
    expect('use24h' in valuesArg).toBe(false)
    expect('ttlDays' in valuesArg).toBe(false)
    expect('defaultVisibility' in valuesArg).toBe(false)

    const setArg = mockOnConflictDoUpdate.mock.calls[0]![0].set as Record<string, unknown>
    expect('dayOverrides' in setArg).toBe(false)
    expect('use24h' in setArg).toBe(false)
    expect('ttlDays' in setArg).toBe(false)
    expect('defaultVisibility' in setArg).toBe(false)
  })

  it('persists defaultVisibility on the insert arm when provided', async () => {
    await saveCalendarPrefs({
      workingHoursStart: 420,
      workingHoursEnd: 1380,
      defaultVisibility: 'busy',
    })

    expect(mockValuesInsert).toHaveBeenCalledWith(
      expect.objectContaining({ defaultVisibility: 'busy' }),
    )
  })

  it('persists defaultVisibility on the update arm when provided', async () => {
    await saveCalendarPrefs({
      workingHoursStart: 420,
      workingHoursEnd: 1380,
      defaultVisibility: 'busy',
    })

    expect(mockOnConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        set: expect.objectContaining({ defaultVisibility: 'busy' }),
      }),
    )
  })

  it.each([true, false])('persists shareDetailsByDefault=%s on both arms', async (value) => {
    await saveCalendarPrefs({
      workingHoursStart: 420,
      workingHoursEnd: 1380,
      shareDetailsByDefault: value,
    })

    expect(mockValuesInsert).toHaveBeenCalledWith(
      expect.objectContaining({ shareDetailsByDefault: value }),
    )
    expect(mockOnConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        set: expect.objectContaining({ shareDetailsByDefault: value }),
      }),
    )
  })

  it('omits shareDetailsByDefault when not provided (no silent reset to false)', async () => {
    await saveCalendarPrefs({ workingHoursStart: 420, workingHoursEnd: 1380 })

    const valuesArg = mockValuesInsert.mock.calls[0]![0] as Record<string, unknown>
    const setArg = mockOnConflictDoUpdate.mock.calls[0]![0].set as Record<string, unknown>
    expect('shareDetailsByDefault' in valuesArg).toBe(false)
    expect('shareDetailsByDefault' in setArg).toBe(false)
  })

  it('returns error when shareDetailsByDefault is not a boolean', async () => {
    const result = await saveCalendarPrefs({
      workingHoursStart: 420,
      workingHoursEnd: 1380,
      shareDetailsByDefault: 'yes',
    })
    expect(result).toHaveProperty('error')
  })

  it('returns error when defaultVisibility is invalid', async () => {
    const result = await saveCalendarPrefs({
      workingHoursStart: 7,
      workingHoursEnd: 23,
      defaultVisibility: 'secret',
    })
    expect(result).toHaveProperty('error')
  })

  it('returns error when dayOverrides has sleep before wake', async () => {
    const result = await saveCalendarPrefs({
      workingHoursStart: 7,
      workingHoursEnd: 23,
      dayOverrides: { '1': { wake: 22, sleep: 6 } },
    })
    expect(result).toHaveProperty('error')
  })
})

describe('saveCalendarPrefs with some of the fields', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    [{ use24h: true }],
    [{ ttlDays: null }],
    [{ ttlDays: 7 }],
    [{ dayOverrides: {} }],
    [{ defaultVisibility: 'private' }],
    [{ shareDetailsByDefault: false }],
  ])('writes only %j to an existing row, and default hours to a new one', async (fields) => {
    expect(await saveCalendarPrefs(fields)).toHaveProperty('data')
    expect(mockValuesInsert.mock.calls[0]![0]).toStrictEqual({
      userId: 'user-123',
      workingHoursStart: DEFAULT_WAKE_MINUTES,
      workingHoursEnd: DEFAULT_SLEEP_MINUTES,
      ...fields,
    })
    expect(mockOnConflictDoUpdate.mock.calls[0]![0].set).toStrictEqual({
      ...fields,
      updatedAt: expect.any(Date),
    })
  })

  it('answers with the stored row', async () => {
    mockReturningUpsert.mockResolvedValueOnce([{ id: 'cp-9', use24h: true, ttlDays: 7 }])
    expect(await saveCalendarPrefs({ use24h: true })).toEqual({
      data: { id: 'cp-9', use24h: true, ttlDays: 7 },
    })
  })

  it.each([
    [{}],
    [{ use24h: undefined }],
    [{ workingHoursStart: 420 }],
    [{ workingHoursEnd: 1380 }],
    [{ use24h: true, userId: 'someone-else' }],
    [null],
  ])('refuses %j and writes nothing', async (input) => {
    expect(await saveCalendarPrefs(input)).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })
})

// Threat model: a 'use server' export is a client-callable POST endpoint, so
// the user comes only from auth() and the input is the flag alone.
describe('setRemindersEnabled', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([true, false])(
    'upserts remindersEnabled=%s for the session user only',
    async (enabled) => {
      const result = await setRemindersEnabled({ enabled })

      expect(result).toEqual({ data: { remindersEnabled: enabled } })
      expect(mockValuesInsert).toHaveBeenCalledWith({
        userId: 'user-123',
        // A new row takes the app's awake hours: the column defaults are 9 to 5.
        workingHoursStart: DEFAULT_WAKE_MINUTES,
        workingHoursEnd: DEFAULT_SLEEP_MINUTES,
        remindersEnabled: enabled,
      })
      expect(mockOnConflictDoUpdate).toHaveBeenCalledWith({
        target: 'calendarPrefs.userId',
        set: { remindersEnabled: enabled, updatedAt: expect.any(Date) },
      })
      expect(revalidatePath).toHaveBeenCalledWith('/settings')
    },
  )

  it('returns Unauthorized without a session and writes nothing', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    expect(await setRemindersEnabled({ enabled: true })).toEqual({ error: 'Unauthorized' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited, before parsing or writing', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)

    expect(await setRemindersEnabled({ enabled: true })).toEqual({ error: 'Too many requests' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  // Saving your own flag is not AI or money work, so the shared guard fails
  // OPEN: an unreachable limiter is reported and the save still happens.
  it('reports an unreachable limiter and still saves the flag', async () => {
    const down = new Error('upstash down')
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(down)

    expect(await setRemindersEnabled({ enabled: true })).toEqual({
      data: { remindersEnabled: true },
    })
    expect(reportError).toHaveBeenCalledWith(down)
    expect(mockValuesInsert).toHaveBeenCalledWith({
      userId: 'user-123',
      workingHoursStart: DEFAULT_WAKE_MINUTES,
      workingHoursEnd: DEFAULT_SLEEP_MINUTES,
      remindersEnabled: true,
    })
  })

  it('reports a timed-out limiter and still saves the flag', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({
      success: true,
      reason: 'timeout',
    } as never)

    expect(await setRemindersEnabled({ enabled: false })).toEqual({
      data: { remindersEnabled: false },
    })
    expect(reportError).toHaveBeenCalledWith(expect.any(Error))
    expect(mockValuesInsert).toHaveBeenCalledWith({
      userId: 'user-123',
      workingHoursStart: DEFAULT_WAKE_MINUTES,
      workingHoursEnd: DEFAULT_SLEEP_MINUTES,
      remindersEnabled: false,
    })
  })

  it.each([
    ['a non-boolean flag', { enabled: 'yes' }],
    ['a missing flag', {}],
    ['a caller-named user', { enabled: true, userId: 'someone-else' }],
  ])('rejects %s without writing', async (_name, input) => {
    expect(await setRemindersEnabled(input)).toEqual({ error: 'Invalid input' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('reports a failed write as an error result', async () => {
    const dbError = new Error('db down')
    mockOnConflictDoUpdate.mockRejectedValueOnce(dbError)

    expect(await setRemindersEnabled({ enabled: true })).toEqual({
      error: 'Failed to save reminders',
    })
    expect(reportError).toHaveBeenCalledWith(dbError)
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

// cybond-specs#17: the Me tab's "What friends see" controls save one field
// at a time, writing ONLY the sharing columns (never the awake hours).
describe('setSharingDefaults', () => {
  beforeEach(() => vi.clearAllMocks())

  it('saves the default visibility alone, upserted for the session user', async () => {
    const result = await setSharingDefaults({ defaultVisibility: 'busy' })
    expect(result).toEqual({ data: { defaultVisibility: 'busy' } })
    expect(mockValuesInsert).toHaveBeenCalledWith({
      userId: 'user-123',
      workingHoursStart: DEFAULT_WAKE_MINUTES,
      workingHoursEnd: DEFAULT_SLEEP_MINUTES,
      defaultVisibility: 'busy',
    })
    expect(mockOnConflictDoUpdate).toHaveBeenCalledWith({
      target: 'calendarPrefs.userId',
      set: { defaultVisibility: 'busy', updatedAt: expect.any(Date) },
    })
  })

  it('saves detail sharing alone, leaving the visibility and hours untouched', async () => {
    const result = await setSharingDefaults({ shareDetailsByDefault: true })
    expect(result).toEqual({ data: { shareDetailsByDefault: true } })
    expect(mockOnConflictDoUpdate).toHaveBeenCalledWith({
      target: 'calendarPrefs.userId',
      set: { shareDetailsByDefault: true, updatedAt: expect.any(Date) },
    })
  })

  it('revalidates every page, so Settings and the Me tab read the new value', async () => {
    await setSharingDefaults({ defaultVisibility: 'friends' })
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it('returns Unauthorized with no session and writes nothing', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await setSharingDefaults({ defaultVisibility: 'busy' })).toEqual({
      error: 'Unauthorized',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('rate-limits on the session user', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await setSharingDefaults({ defaultVisibility: 'busy' })).toEqual({
      error: 'Too many requests',
    })
    expect(ratelimit.limit).toHaveBeenCalledWith('user-123')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it.each([
    [{}],
    [{ defaultVisibility: 'everyone' }],
    [{ shareDetailsByDefault: 'yes' }],
    [{ defaultVisibility: 'busy', userId: 'someone-else' }],
    [{ defaultVisibility: 'busy', workingHoursStart: 0 }],
    [null],
  ])('refuses invalid or extra input %j and writes nothing', async (input) => {
    expect(await setSharingDefaults(input)).toEqual({ error: 'Invalid input' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('reports a failed write and returns an error instead of throwing', async () => {
    const failure = new Error('db down')
    mockOnConflictDoUpdate.mockImplementationOnce(() => {
      throw failure
    })
    expect(await setSharingDefaults({ shareDetailsByDefault: false })).toEqual({
      error: 'Failed to save sharing defaults',
    })
    expect(reportError).toHaveBeenCalledWith(failure)
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
