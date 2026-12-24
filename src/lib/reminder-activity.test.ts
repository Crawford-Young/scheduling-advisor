import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACTIVITY_NOTE_INTERVAL_MS,
  ACTIVITY_NOTE_TIMEOUT_MS,
  ACTIVITY_TTL_MS,
  REMINDER_ACTIVITY_KEY,
  createActivityNoter,
  notingActivity,
} from './reminder-activity'

const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError }))

const NOW = new Date('2026-12-22T09:00:00.000Z')
const set = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW })
  set.mockResolvedValue('OK')
})

afterEach(() => {
  vi.useRealTimers()
})

describe('createActivityNoter', () => {
  it('stores the time, and nothing about who was active', async () => {
    await createActivityNoter({ set })()
    expect(set).toHaveBeenCalledExactlyOnceWith(REMINDER_ACTIVITY_KEY, NOW.getTime(), {
      px: ACTIVITY_TTL_MS,
    })
  })

  it('stores once per interval, then again', async () => {
    const note = createActivityNoter({ set })
    await note()
    vi.setSystemTime(NOW.getTime() + ACTIVITY_NOTE_INTERVAL_MS - 1)
    await note()
    expect(set).toHaveBeenCalledTimes(1)
    vi.setSystemTime(NOW.getTime() + ACTIVITY_NOTE_INTERVAL_MS)
    await note()
    expect(set).toHaveBeenCalledTimes(2)
  })

  it('reports a failed store by its kind only, never throws, and tries again next time', async () => {
    set.mockRejectedValueOnce(new Error('command was: SET secret'))
    const note = createActivityNoter({ set })
    await expect(note()).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(String(reportError.mock.calls[0]?.[0])).not.toContain('secret')
    await note()
    expect(set).toHaveBeenCalledTimes(2)
  })

  it('gives up on a store that never answers', async () => {
    set.mockReturnValueOnce(new Promise(() => {}))
    const noted = createActivityNoter({ set })()
    await vi.advanceTimersByTimeAsync(ACTIVITY_NOTE_TIMEOUT_MS)
    await expect(noted).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})

describe('notingActivity', () => {
  const resetUsedTokens = vi.fn<(identifier: string) => Promise<void>>()

  it('answers as the limiter does, once the activity is noted too', async () => {
    let noted: () => void = () => {}
    const note = vi.fn(() => new Promise<void>((resolve) => (noted = resolve)))
    const limit = vi.fn().mockResolvedValue({ success: false, reason: 'cacheBlock' })
    const settled = vi.fn()
    const answer = notingActivity({ limit, resetUsedTokens }, note).limit('user-1')
    void answer.then(settled)

    // Both start at once: the note adds no wait of its own.
    expect(limit).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(note).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).not.toHaveBeenCalled()
    noted()
    await expect(answer).resolves.toEqual({ success: false, reason: 'cacheBlock' })
  })

  it('passes a limiter failure through to the guard', async () => {
    const limit = vi.fn().mockRejectedValue(new Error('down'))
    await expect(
      notingActivity({ limit, resetUsedTokens }, () => Promise.resolve()).limit('user-1'),
    ).rejects.toThrow('down')
  })

  // A reset clears a person's keys; nobody is active because of it.
  it('resets a key as the limiter does, and notes nothing', async () => {
    const note = vi.fn(() => Promise.resolve())
    const reset = vi.fn((identifier: string) => Promise.reject(new Error(`no ${identifier}`)))
    const limiter = notingActivity({ limit: vi.fn(), resetUsedTokens: reset }, note)
    await expect(limiter.resetUsedTokens('user-1')).rejects.toThrow('no user-1')
    expect(note).not.toHaveBeenCalled()
  })
})
