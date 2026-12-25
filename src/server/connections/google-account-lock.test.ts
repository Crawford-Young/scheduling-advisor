// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const redis = vi.hoisted(() => ({ set: vi.fn(), eval: vi.fn(), get: vi.fn() }))
vi.mock('@/lib/redis', () => ({ redis }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }))

import { logger } from '@/lib/logger'
import {
  GOOGLE_ACCOUNT_LOCK_DEADLINE_MS,
  GOOGLE_ACCOUNT_LOCK_TTL_MS,
  GOOGLE_ACCOUNT_LOCK_WAIT_MS,
  lockGoogleAccount,
} from './google-account-lock'

const REVOKE_TIMEOUT_MS = 10_000

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('lockGoogleAccount', () => {
  it('outlives a revoke that timed out', () => {
    expect(GOOGLE_ACCOUNT_LOCK_TTL_MS).toBeGreaterThan(2 * REVOKE_TIMEOUT_MS)
  })

  it('takes one key per Google account, which does not name it, with the TTL', async () => {
    redis.set.mockResolvedValue('OK')
    expect((await lockGoogleAccount('google-1')).status).toBe('held')
    await lockGoogleAccount('google-1')
    await lockGoogleAccount('google-2')
    const [first, again, other] = redis.set.mock.calls.map(([key]) => String(key))
    expect(first).toMatch(/^google-account:[0-9a-f]{64}$/)
    expect(again).toBe(first)
    expect(other).not.toBe(first)
    expect(redis.set.mock.lastCall![2]).toEqual({ nx: true, px: GOOGLE_ACCOUNT_LOCK_TTL_MS })
  })

  it('waits for whoever holds it', async () => {
    redis.set.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue('OK')
    const lock = lockGoogleAccount('google-1')
    await vi.runAllTimersAsync()
    expect((await lock).status).toBe('held')
    expect(redis.set).toHaveBeenCalledTimes(3)
  })

  it('gives up on one that stays held', async () => {
    redis.set.mockResolvedValue(null)
    const started = Date.now()
    const lock = lockGoogleAccount('google-1')
    await vi.runAllTimersAsync()
    expect(await lock).toEqual({ status: 'busy' })
    expect(Date.now() - started).toBe(GOOGLE_ACCOUNT_LOCK_WAIT_MS)
  })

  it('does not wait for a Redis that is down', async () => {
    redis.set.mockRejectedValue(new Error('down'))
    expect(await lockGoogleAccount('google-1')).toEqual({ status: 'unavailable' })
    expect(redis.set).toHaveBeenCalledOnce()
  })

  describe('when Redis is slow to answer', () => {
    const inTime = GOOGLE_ACCOUNT_LOCK_DEADLINE_MS
    const after = (ms: number, answer: unknown) => () =>
      new Promise((resolve) => setTimeout(() => resolve(answer), ms))

    it('gives up on one that never answers', async () => {
      redis.set.mockReturnValue(new Promise(() => undefined))
      const started = Date.now()
      const lock = lockGoogleAccount('google-1')
      await vi.runAllTimersAsync()
      expect(await lock).toEqual({ status: 'unavailable' })
      expect(Date.now() - started).toBe(inTime)
      expect(logger.warn).toHaveBeenCalledOnce()
    })

    it('gives up on one that refuses slowly', async () => {
      redis.set.mockImplementation(async () => {
        await after(inTime - 1, null)()
        throw new Error('down')
      })
      redis.eval.mockImplementation(after(inTime, 1))
      const started = Date.now()
      const lock = lockGoogleAccount('google-1').then((taken) => [taken, Date.now() - started])
      await vi.runAllTimersAsync()
      expect(await lock).toEqual([{ status: 'unavailable' }, inTime])
    })

    it('frees a lock that arrives once nobody waits for it', async () => {
      redis.set.mockImplementation(after(inTime + 1, 'OK'))
      const lock = lockGoogleAccount('google-1')
      await vi.advanceTimersByTimeAsync(inTime)
      expect(await lock).toEqual({ status: 'unavailable' })
      expect(redis.eval).not.toHaveBeenCalled()
      await vi.runAllTimersAsync()
      const [key, value] = redis.set.mock.lastCall!
      expect(redis.eval).toHaveBeenCalledExactlyOnceWith(expect.any(String), [key], [value])
    })

    it('frees nothing when what arrives late is a refusal, and stops asking', async () => {
      redis.set.mockImplementation(after(inTime + 1, null))
      const lock = lockGoogleAccount('google-1')
      await vi.runAllTimersAsync()
      expect(await lock).toEqual({ status: 'unavailable' })
      expect(redis.set).toHaveBeenCalledOnce()
      expect(redis.eval).not.toHaveBeenCalled()
    })

    it('still says someone holds it, once that is known', async () => {
      redis.set.mockResolvedValueOnce(null).mockReturnValue(new Promise(() => undefined))
      const lock = lockGoogleAccount('google-1')
      await vi.runAllTimersAsync()
      expect(await lock).toEqual({ status: 'busy' })
    })

    it('leaves a lock to lapse when its release gets no answer', async () => {
      redis.set.mockResolvedValue('OK')
      redis.eval.mockReturnValue(new Promise(() => undefined))
      const lock = await lockGoogleAccount('google-1')
      const started = Date.now()
      const released = lock.status === 'held' && lock.release()
      await vi.runAllTimersAsync()
      await released
      expect(redis.eval).toHaveBeenCalledOnce()
      expect(Date.now() - started).toBe(inTime)
      expect(logger.warn).toHaveBeenCalledOnce()
    })
  })
})
