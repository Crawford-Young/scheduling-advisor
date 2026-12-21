import { beforeEach, describe, expect, it, vi } from 'vitest'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', () => ({ toast: { error: toastError } }))

import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

import {
  noticeSignedOut,
  SIGN_IN_AGAIN_LABEL,
  SIGNED_OUT_NOTICE,
  SIGNED_OUT_TOAST_ID,
} from './signed-out-notice'

interface ToastOptions {
  readonly id: string
  readonly duration: number
  readonly action: { readonly label: string; readonly onClick: (event: unknown) => void }
}

function shownOptions(): ToastOptions {
  return toastError.mock.calls[0]?.[1] as ToastOptions
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('noticeSignedOut', () => {
  it('shows the one signed-out notice for a signed-out server action, and says so', () => {
    expect(noticeSignedOut(new Error(SIGNED_OUT_ACTION_MESSAGE))).toBe(true)
    expect(toastError).toHaveBeenCalledOnce()
    expect(toastError.mock.calls[0]?.[0]).toBe(SIGNED_OUT_NOTICE)
    const options = shownOptions()
    // One id, so callers failing together (reminders, the token chip) show one notice.
    expect(options.id).toBe(SIGNED_OUT_TOAST_ID)
    // It stays until the person acts: the session will not come back by itself.
    expect(options.duration).toBe(Number.POSITIVE_INFINITY)
    expect(options.action.label).toBe(SIGN_IN_AGAIN_LABEL)
  })

  it('uses the words the chat already shows for an ended session', () => {
    expect(SIGNED_OUT_NOTICE).toBe('You are signed out.')
    expect(SIGN_IN_AGAIN_LABEL).toBe('Sign in again')
  })

  it('sends the person to /login, to come back to this page, only when asked', () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    noticeSignedOut(new Error(SIGNED_OUT_ACTION_MESSAGE))
    expect(assign).not.toHaveBeenCalled()
    // The click event is never taken for the location.
    shownOptions().action.onClick({ type: 'click' })
    expect(assign).toHaveBeenCalledOnce()
    expect(String(assign.mock.calls[0]?.[0]).startsWith('/login')).toBe(true)
    assign.mockRestore()
  })

  it.each([
    new Error('An unexpected response was received from the server.'),
    new Error('net'),
    null,
  ])('leaves any other failure to its caller: %o', (error) => {
    expect(noticeSignedOut(error)).toBe(false)
    expect(toastError).not.toHaveBeenCalled()
  })
})
