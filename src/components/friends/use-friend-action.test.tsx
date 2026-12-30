import { act, renderHook, waitFor } from '@testing-library/react'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { useFriendRequestAction } from './use-friend-action'

const refreshMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

const catchUpMock = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/use-refresh-when-reachable', () => ({
  useRefreshWhenReachable: (refresh: () => void) => () => {
    catchUpMock()
    refresh()
  },
}))

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
}))

beforeEach(() => {
  refreshMock.mockReset()
  toastErrorMock.mockReset()
})

describe('useFriendRequestAction', () => {
  it('refreshes after an action that succeeds', async () => {
    const { result } = renderHook(() => useFriendRequestAction())
    act(() => result.current.run(() => Promise.resolve({ data: null })))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    expect(result.current.hasError).toBe(false)
  })

  it('flags an inline error, and refreshes nothing, when the action refuses', async () => {
    const { result } = renderHook(() => useFriendRequestAction())
    act(() => result.current.run(() => Promise.resolve({ error: 'Not found' })))
    await waitFor(() => expect(result.current.hasError).toBe(true))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows only the update notice when an older build runs the action', async () => {
    const { result } = renderHook(() => useFriendRequestAction())
    act(() =>
      result.current.run(() =>
        Promise.reject(new UnrecognizedActionError('Server Action not found')),
      ),
    )
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.hasError).toBe(false)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says an unanswered action could not be confirmed, then catches the page up', async () => {
    catchUpMock.mockReset()
    toastErrorMock.mockReset()
    const { result } = renderHook(() => useFriendRequestAction())
    act(() => result.current.run(() => Promise.reject(new TypeError('Failed to fetch'))))
    await waitFor(() => expect(catchUpMock).toHaveBeenCalledOnce())
    expect(toastErrorMock).toHaveBeenCalledWith(UNCONFIRMED_NOTICE, expect.anything())
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.hasError).toBe(false)
    expect(refreshMock).toHaveBeenCalled()
  })
})
