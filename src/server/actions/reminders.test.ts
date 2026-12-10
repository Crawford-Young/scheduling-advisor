import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/queries/reminders', () => ({ getDueReminders: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

import { auth } from '@/auth'
import { getDueReminders } from '@/server/queries/reminders'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import { fetchDueReminders } from './reminders'

const DUE = [
  {
    id: 'event-1',
    title: 'Strength',
    startAt: '2026-12-10T10:00:00.000Z',
    endAt: '2026-12-10T11:00:00.000Z',
  },
]

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: 'user-1' } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
  vi.mocked(getDueReminders).mockResolvedValue(DUE)
})

describe('fetchDueReminders', () => {
  it('takes no arguments: identity comes only from auth()', () => {
    expect(fetchDueReminders.length).toBe(0)
  })

  it('returns the session user’s due reminders', async () => {
    await expect(fetchDueReminders()).resolves.toEqual(DUE)
    expect(checkRateLimit).toHaveBeenCalledWith('user-1')
  })

  it('returns nothing when signed out, without reading', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(fetchDueReminders()).resolves.toEqual([])
    expect(getDueReminders).not.toHaveBeenCalled()
  })

  it('returns nothing when rate limited', async () => {
    vi.mocked(checkRateLimit).mockResolvedValueOnce('limited')
    await expect(fetchDueReminders()).resolves.toEqual([])
    expect(getDueReminders).not.toHaveBeenCalled()
  })

  it('fails soft: a failed read reports and returns nothing', async () => {
    const error = new Error('db down')
    vi.mocked(getDueReminders).mockRejectedValueOnce(error)
    await expect(fetchDueReminders()).resolves.toEqual([])
    expect(reportError).toHaveBeenCalledWith(error)
  })
})
