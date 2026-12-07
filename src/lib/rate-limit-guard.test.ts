import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockLimit, mockReportError } = vi.hoisted(() => ({
  mockLimit: vi.fn(),
  mockReportError: vi.fn(),
}))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/report-error', () => ({ reportError: mockReportError }))

import { checkRateLimit, UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'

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
