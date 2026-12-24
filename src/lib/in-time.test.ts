import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inTime } from './in-time'

describe('inTime', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives the answer that comes in time, and leaves no timer', async () => {
    expect(await inTime(Promise.resolve('done'), 1_000)).toBe('done')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives null once the time runs out, not before', async () => {
    let answer: string | null | undefined
    void inTime(new Promise<string>(() => {}), 1_000).then((value) => {
      answer = value
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(answer).toBeNull()
  })

  it('passes a failure on, and leaves no timer', async () => {
    await expect(inTime(Promise.reject(new Error('no')), 1_000)).rejects.toThrow('no')
    expect(vi.getTimerCount()).toBe(0)
  })
})
