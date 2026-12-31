import { act, renderHook, waitFor } from '@testing-library/react'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import {
  ALREADY_CONNECTED,
  FRIENDSHIP_NOT_FOUND,
  REQUEST_NOT_FOUND,
} from '@/lib/friendship-refusals'
import {
  FRIEND_ACTION_ERROR_MESSAGE,
  FRIEND_ACTION_OUT_OF_DATE_MESSAGE,
  useFriendRequestAction,
} from './use-friend-action'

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
    expect(result.current.error).toBeNull()
  })

  it('flags an inline error, and refreshes nothing, when the action refuses', async () => {
    const { result } = renderHook(() => useFriendRequestAction())
    act(() => result.current.run(() => Promise.resolve({ error: 'Rate limited' })))
    await waitFor(() => expect(result.current.error).toBe(FRIEND_ACTION_ERROR_MESSAGE))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it.each([REQUEST_NOT_FOUND, FRIENDSHIP_NOT_FOUND, ALREADY_CONNECTED])(
    'says the page was out of date, and brings it up to date, on "%s"',
    async (error) => {
      const { result } = renderHook(() => useFriendRequestAction())
      const answered = { onDone: vi.fn(), onOutOfDate: vi.fn() }
      act(() => result.current.run(() => Promise.resolve({ error }), answered))
      await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
      expect(result.current.error).toBe(FRIEND_ACTION_OUT_OF_DATE_MESSAGE)
      // "You are now friends" must not be read out for a refused press.
      expect(answered.onDone).not.toHaveBeenCalled()
      expect(answered.onOutOfDate).toHaveBeenCalledOnce()
    },
  )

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
    expect(result.current.error).toBeNull()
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
    expect(result.current.error).toBeNull()
    expect(refreshMock).toHaveBeenCalled()
  })
})
