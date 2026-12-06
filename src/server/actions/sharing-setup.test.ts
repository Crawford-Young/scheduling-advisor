import { describe, it, expect, vi, beforeEach } from 'vitest'

// cybond-specs#8: one-time sharing setup. Accept -> friends + shared details;
// decline -> details hidden, default visibility untouched; both stamp
// sharingSetupAt. Identity from auth() only, strict input, rate-limited,
// {data}|{error}, never throws.

const mockReturning = vi.hoisted(() => vi.fn())
const mockOnConflictDoUpdate = vi.hoisted(() => vi.fn())
const mockValues = vi.hoisted(() => vi.fn())
const mockInsert = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }) }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
vi.mock('@/db', () => ({ db: { insert: mockInsert } }))
vi.mock('@/db/schema', () => ({ calendarPrefs: { userId: 'calendarPrefs.userId' } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

import { answerSharingSetup } from '@/server/actions/sharing-setup'
import { calendarPrefs } from '@/db/schema'

beforeEach(() => {
  vi.clearAllMocks()
  mockReturning.mockResolvedValue([{ userId: 'user-123' }])
  mockOnConflictDoUpdate.mockReturnValue({ returning: mockReturning })
  mockValues.mockReturnValue({ onConflictDoUpdate: mockOnConflictDoUpdate })
  mockInsert.mockReturnValue({ values: mockValues })
})

describe('module export shape', () => {
  it('every export is a function (use server contract)', async () => {
    const mod = await import('@/server/actions/sharing-setup')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('answerSharingSetup', () => {
  it('returns Unauthorized with no session and writes nothing', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const result = await answerSharingSetup({ accept: true })
    expect(result).toEqual({ error: 'Unauthorized', code: 'unauthorized' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited, rate-limiting on the session user', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    const result = await answerSharingSetup({ accept: true })
    expect(result).toEqual({ error: 'Too many requests', code: 'rate_limited' })
    expect(vi.mocked(ratelimit.limit)).toHaveBeenCalledWith('user-123')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('fails OPEN when the rate limiter is unreachable: reports it and still saves', async () => {
    const { ratelimit } = await import('@/lib/redis')
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    const result = await answerSharingSetup({ accept: true })
    expect(result).toHaveProperty('data')
    const { reportError } = await import('@/lib/report-error')
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(mockInsert).toHaveBeenCalledTimes(1)
  })

  it('accept: friends + shared details + stamped, upserted for the session user', async () => {
    const before = Date.now()
    const result = await answerSharingSetup({ accept: true })
    const after = Date.now()

    expect(result).toHaveProperty('data')
    expect(mockInsert).toHaveBeenCalledWith(calendarPrefs)
    const values = mockValues.mock.calls[0]![0] as Record<string, unknown>
    expect(values).toMatchObject({
      userId: 'user-123',
      defaultVisibility: 'friends',
      shareDetailsByDefault: true,
    })
    const stamp = values.sharingSetupAt as Date
    expect(stamp).toBeInstanceOf(Date)
    expect(stamp.getTime()).toBeGreaterThanOrEqual(before)
    expect(stamp.getTime()).toBeLessThanOrEqual(after)

    const conflict = mockOnConflictDoUpdate.mock.calls[0]![0] as {
      target: unknown
      set: Record<string, unknown>
    }
    expect(conflict.target).toBe(calendarPrefs.userId)
    expect(conflict.set).toMatchObject({
      defaultVisibility: 'friends',
      shareDetailsByDefault: true,
    })
    expect(conflict.set.sharingSetupAt).toBeInstanceOf(Date)
  })

  it('decline: details hidden + stamped, and an existing default visibility is left alone', async () => {
    const result = await answerSharingSetup({ accept: false })

    expect(result).toHaveProperty('data')
    const values = mockValues.mock.calls[0]![0] as Record<string, unknown>
    expect(values).toMatchObject({ userId: 'user-123', shareDetailsByDefault: false })
    expect(values.sharingSetupAt).toBeInstanceOf(Date)
    // A new prefs row takes the column default ('private'); an existing one
    // keeps whatever the person already chose.
    expect(values).not.toHaveProperty('defaultVisibility')
    const conflict = mockOnConflictDoUpdate.mock.calls[0]![0] as { set: Record<string, unknown> }
    expect(conflict.set).toMatchObject({ shareDetailsByDefault: false })
    expect(conflict.set.sharingSetupAt).toBeInstanceOf(Date)
    expect(conflict.set).not.toHaveProperty('defaultVisibility')
  })

  it.each([true, false])(
    'accept=%s: a NEW prefs row gets the 07:00-23:00 default awake hours, an existing row keeps its own',
    async (accept) => {
      // cybond-specs#15: the column default is still 09:00-17:00, so the insert
      // must carry the app default explicitly or every new user who answers the
      // setup step is stored at 9-5.
      await answerSharingSetup({ accept })

      const values = mockValues.mock.calls[0]![0] as Record<string, unknown>
      expect(values).toMatchObject({ workingHoursStart: 420, workingHoursEnd: 1380 })
      const conflict = mockOnConflictDoUpdate.mock.calls[0]![0] as { set: Record<string, unknown> }
      expect(conflict.set).not.toHaveProperty('workingHoursStart')
      expect(conflict.set).not.toHaveProperty('workingHoursEnd')
    },
  )

  it('rejects an extra key such as userId (strict input) without writing', async () => {
    const result = await answerSharingSetup({ accept: true, userId: 'someone-else' })
    expect(result).toMatchObject({ code: 'invalid' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it.each([{}, { accept: 'yes' }, { accept: 1 }, { accept: null }, null, undefined, 'true'])(
    'rejects invalid input %j without writing',
    async (input) => {
      const result = await answerSharingSetup(input)
      expect(result).toMatchObject({ code: 'invalid' })
      expect(mockInsert).not.toHaveBeenCalled()
    },
  )

  it('never writes under a client-supplied identity', async () => {
    await answerSharingSetup({ accept: true })
    expect((mockValues.mock.calls[0]![0] as { userId: string }).userId).toBe('user-123')
  })

  it('returns an error (does not throw) when the database write fails', async () => {
    mockReturning.mockRejectedValueOnce(new Error('db down'))
    await expect(answerSharingSetup({ accept: true })).resolves.toEqual({
      error: 'Failed to save your answer',
      code: 'failed',
    })
  })
})
