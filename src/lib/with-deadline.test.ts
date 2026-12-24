import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withDeadline } from './with-deadline'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('withDeadline', () => {
  it('answers with the work and leaves no timer behind', async () => {
    await expect(withDeadline(Promise.resolve('done'), 1000, 'too slow')).resolves.toBe('done')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('passes a failure through', async () => {
    await expect(withDeadline(Promise.reject(new Error('boom')), 1000, 'too slow')).rejects.toThrow(
      'boom',
    )
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects at the deadline when the work never settles', async () => {
    const late = expect(withDeadline(new Promise(() => {}), 1000, 'too slow')).rejects.toThrow(
      'too slow',
    )
    await vi.advanceTimersByTimeAsync(1000)
    await late
  })
})
