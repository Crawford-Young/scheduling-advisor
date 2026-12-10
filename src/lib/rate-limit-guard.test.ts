import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockLimit, mockReportError } = vi.hoisted(() => ({
  mockLimit: vi.fn(),
  mockReportError: vi.fn(),
}))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/report-error', () => ({ reportError: mockReportError }))

import {
  checkRateLimit,
  PEEK_TIMEOUT_MS,
  peekRateLimit,
  UNAVAILABLE_MESSAGE,
} from '@/lib/rate-limit-guard'

const OUTAGE = new Error('upstash unreachable')

describe('checkRateLimit', () => {
  beforeEach(() => vi.clearAllMocks())

  it('is "ok" when the limiter allows, rate-limiting on the identifier', async () => {
    mockLimit.mockResolvedValueOnce({ success: true })
    expect(await checkRateLimit('user-1')).toBe('ok')
    expect(mockLimit).toHaveBeenCalledWith('user-1')
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('is "limited" when over the limit, fail-open or fail-closed alike', async () => {
    mockLimit.mockResolvedValue({ success: false })
    expect(await checkRateLimit('user-1')).toBe('limited')
    expect(await checkRateLimit('user-1', { failClosed: true })).toBe('limited')
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('fails OPEN by default: a throwing limiter reads "ok" and is reported', async () => {
    mockLimit.mockRejectedValueOnce(OUTAGE)
    expect(await checkRateLimit('user-1')).toBe('ok')
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(OUTAGE)
  })

  it('fails CLOSED when asked: a throwing limiter reads "unavailable" and is reported', async () => {
    mockLimit.mockRejectedValueOnce(OUTAGE)
    expect(await checkRateLimit('user-1', { failClosed: true })).toBe('unavailable')
    expect(mockReportError).toHaveBeenCalledWith(OUTAGE)
  })

  it('treats a limiter timeout (resolved as allowed by the library) as an outage', async () => {
    mockLimit.mockResolvedValue({ success: true, reason: 'timeout' })
    expect(await checkRateLimit('user-1')).toBe('ok')
    expect(await checkRateLimit('user-1', { failClosed: true })).toBe('unavailable')
    expect(mockReportError).toHaveBeenCalledTimes(2)
    expect(mockReportError.mock.calls[0]?.[0]).toBeInstanceOf(Error)
  })

  it('never throws', async () => {
    mockLimit.mockRejectedValue(OUTAGE)
    await expect(checkRateLimit('u')).resolves.toBeDefined()
    await expect(checkRateLimit('u', { failClosed: true })).resolves.toBeDefined()
  })

  it('uses a dedicated limiter when given one, never the shared limiter', async () => {
    const dedicated = { limit: vi.fn().mockResolvedValue({ success: false }) }
    expect(await checkRateLimit('promo:user-1', { limiter: dedicated })).toBe('limited')
    expect(dedicated.limit).toHaveBeenCalledWith('promo:user-1')
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('applies the outage rules to a dedicated limiter too', async () => {
    const dedicated = { limit: vi.fn().mockRejectedValue(OUTAGE) }
    expect(await checkRateLimit('u', { limiter: dedicated, failClosed: true })).toBe('unavailable')
    expect(mockReportError).toHaveBeenCalledWith(OUTAGE)
  })

  it('has the shared unavailable copy', () => {
    expect(UNAVAILABLE_MESSAGE).toBe('Service unavailable, try again')
  })
})

describe('peekRateLimit', () => {
  const remaining = (left: number) => ({
    getRemaining: vi.fn().mockResolvedValue({ remaining: left, reset: 0, limit: 10 }),
    limit: vi.fn(),
  })

  beforeEach(() => vi.clearAllMocks())
  afterEach(() => vi.useRealTimers())

  it('reads the budget left on the identifier without spending any of it', async () => {
    const limiter = remaining(3)
    expect(await peekRateLimit('mcp:ip:1', { limiter })).toBe('ok')
    expect(limiter.getRemaining).toHaveBeenCalledWith('mcp:ip:1')
    expect(limiter.limit).not.toHaveBeenCalled()
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('is "limited" once nothing remains, fail-open or fail-closed alike', async () => {
    const limiter = remaining(0)
    expect(await peekRateLimit('k', { limiter })).toBe('limited')
    expect(await peekRateLimit('k', { limiter, failClosed: true })).toBe('limited')
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('fails OPEN by default and CLOSED when asked, reporting the outage', async () => {
    const limiter = { getRemaining: vi.fn().mockRejectedValue(OUTAGE) }
    expect(await peekRateLimit('k', { limiter })).toBe('ok')
    expect(await peekRateLimit('k', { limiter, failClosed: true })).toBe('unavailable')
    expect(mockReportError).toHaveBeenCalledTimes(2)
    expect(mockReportError).toHaveBeenCalledWith(OUTAGE)
  })

  it('treats a read that hangs past the timeout as an outage (the library races only limit)', async () => {
    vi.useFakeTimers()
    const limiter = { getRemaining: vi.fn(() => new Promise<never>(() => {})) }
    const outcome = peekRateLimit('k', { limiter })
    await vi.advanceTimersByTimeAsync(PEEK_TIMEOUT_MS)
    expect(await outcome).toBe('ok')
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves no timer behind once the read answers', async () => {
    vi.useFakeTimers()
    expect(await peekRateLimit('k', { limiter: remaining(1) })).toBe('ok')
    expect(vi.getTimerCount()).toBe(0)
  })
})
