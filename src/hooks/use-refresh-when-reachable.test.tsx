import { StrictMode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HTTP_UNAUTHORIZED } from '@/lib/login-callback'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import {
  FIRST_RETRY_MS,
  LONGEST_RETRY_MS,
  useRefreshWhenReachable,
} from './use-refresh-when-reachable'

const toastErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', () => ({ toast: { error: toastErrorMock } }))

const fetchMock = vi.fn<typeof fetch>()
const refresh = vi.fn()

const answer = (status: number): Response => new Response('[]', { status })
const pass = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  refresh.mockReset()
  toastErrorMock.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useRefreshWhenReachable', () => {
  it('refreshes once as soon as the server answers', async () => {
    fetchMock.mockResolvedValue(answer(200))
    const { result } = renderHook(() => useRefreshWhenReachable(refresh))
    expect(fetchMock).not.toHaveBeenCalled()
    act(() => result.current())
    await pass(0)
    expect(refresh).toHaveBeenCalledOnce()
    await pass(LONGEST_RETRY_MS)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('waits longer after each failed check, up to the longest wait, and never refreshes meanwhile', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const { result } = renderHook(() => useRefreshWhenReachable(refresh))
    act(() => result.current())
    await pass(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await pass(FIRST_RETRY_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await pass(FIRST_RETRY_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await pass(FIRST_RETRY_MS)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await pass(LONGEST_RETRY_MS * 10)
    const calls = fetchMock.mock.calls.length
    await pass(LONGEST_RETRY_MS)
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('treats a server error as not reachable yet', async () => {
    fetchMock.mockResolvedValueOnce(answer(500)).mockResolvedValue(answer(200))
    const { result } = renderHook(() => useRefreshWhenReachable(refresh))
    act(() => result.current())
    await pass(0)
    expect(refresh).not.toHaveBeenCalled()
    await pass(FIRST_RETRY_MS)
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('checks at once when the browser comes back online', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fetchMock.mockResolvedValue(answer(200))
    const { result } = renderHook(() => useRefreshWhenReachable(refresh))
    act(() => result.current())
    await pass(0)
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    await pass(0)
    expect(refresh).toHaveBeenCalledOnce()
    await pass(LONGEST_RETRY_MS)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a second start replaces the first, so one refresh follows', async () => {
    fetchMock.mockResolvedValue(answer(200))
    const { result } = renderHook(() => useRefreshWhenReachable(refresh))
    act(() => {
      result.current()
      result.current()
    })
    await pass(0)
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('shows the signed-out notice and stops when the session has ended', async () => {
    fetchMock.mockResolvedValue(answer(HTTP_UNAUTHORIZED))
    const { result } = renderHook(() => useRefreshWhenReachable(refresh))
    act(() => result.current())
    await pass(LONGEST_RETRY_MS)
    expect(toastErrorMock).toHaveBeenCalledWith(SIGNED_OUT_NOTICE, expect.anything())
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('stops when the page goes away, a check in the air included', async () => {
    let settle: (response: Response) => void = () => undefined
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)))
    const { result, unmount } = renderHook(() => useRefreshWhenReachable(refresh))
    act(() => result.current())
    unmount()
    settle(answer(200))
    await pass(LONGEST_RETRY_MS)
    expect(refresh).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('does nothing when asked after the page has gone', async () => {
    fetchMock.mockResolvedValue(answer(200))
    const { result, unmount } = renderHook(() => useRefreshWhenReachable(refresh))
    unmount()
    act(() => result.current())
    await pass(LONGEST_RETRY_MS)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('still works when its effects run twice, as in Strict Mode', async () => {
    fetchMock.mockResolvedValue(answer(200))
    const { result } = renderHook(() => useRefreshWhenReachable(refresh), { wrapper: StrictMode })
    act(() => result.current())
    await pass(0)
    expect(refresh).toHaveBeenCalledOnce()
  })
})
