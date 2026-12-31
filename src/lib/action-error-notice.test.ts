import { beforeEach, describe, expect, it, vi } from 'vitest'
// The error Next's client throws when the server does not know the action id
// (it answers 409 "Server Action unavailable." with x-nextjs-action-not-found).
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', () => ({ toast: { error: toastError } }))
const reportBoundaryError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client-error', () => ({ reportBoundaryError, sendClientError: vi.fn() }))

import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'

import {
  isStaleBuildError,
  noticeActionError,
  noticeStaleBuild,
  noticeActionErrorEvent,
  noticeElse,
  noticeOrThrow,
  noticeThen,
  noticeUnconfirmed,
  NOTICED,
  RELOAD_LABEL,
  STALE_BUILD_NOTICE,
  STALE_BUILD_TOAST_ID,
  UNCONFIRMED,
  UNCONFIRMED_NOTICE,
  UNCONFIRMED_TOAST_ID,
} from './action-error-notice'

interface ToastOptions {
  readonly id: string
  readonly duration: number
  readonly action: { readonly label: string; readonly onClick: (event: unknown) => void }
}

function staleBuild(): Error {
  return new UnrecognizedActionError('Server Action "abc" was not found on the server.')
}

function shownOptions(): ToastOptions {
  return toastError.mock.calls[0]?.[1] as ToastOptions
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('isStaleBuildError', () => {
  it('is true only for the action-not-found error of an older build', () => {
    expect(isStaleBuildError(staleBuild())).toBe(true)
    // The same words on a plain Error are not Next's signal.
    expect(isStaleBuildError(new Error('Server Action unavailable.'))).toBe(false)
    expect(isStaleBuildError(null)).toBe(false)
  })
})

describe('noticeStaleBuild', () => {
  it('says the app was updated and offers a reload, and says it did', () => {
    expect(noticeStaleBuild(staleBuild())).toBe(true)
    expect(toastError).toHaveBeenCalledOnce()
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    const options = shownOptions()
    // One id, so every save failing in the stale tab shows one notice.
    expect(options.id).toBe(STALE_BUILD_TOAST_ID)
    // It stays: nothing in this tab can save until it is reloaded.
    expect(options.duration).toBe(Number.POSITIVE_INFINITY)
    expect(options.action.label).toBe(RELOAD_LABEL)
  })

  it('names the update and the reload in plain words', () => {
    expect(STALE_BUILD_NOTICE).toBe(
      'Cybond has been updated. Reload the page to keep going. Copy anything you typed first.',
    )
    expect(RELOAD_LABEL).toBe('Reload')
  })

  it('reloads only when the person asks, so nothing typed is thrown away', () => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    noticeStaleBuild(staleBuild())
    expect(reload).not.toHaveBeenCalled()
    shownOptions().action.onClick({ type: 'click' })
    expect(reload).toHaveBeenCalledOnce()
    reload.mockRestore()
  })

  it.each([new Error(SIGNED_OUT_ACTION_MESSAGE), new Error('net'), undefined])(
    'leaves any other failure to its caller: %o',
    (error) => {
      expect(noticeStaleBuild(error)).toBe(false)
      expect(toastError).not.toHaveBeenCalled()
    },
  )
})

describe('noticeActionError', () => {
  it('shows the signed-out notice for an ended session', () => {
    expect(noticeActionError(new Error(SIGNED_OUT_ACTION_MESSAGE))).toBe(true)
    expect(toastError.mock.calls[0]?.[0]).toBe(SIGNED_OUT_NOTICE)
  })

  it('shows the updated notice for an older build', () => {
    expect(noticeActionError(staleBuild())).toBe(true)
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
  })

  it('leaves any other failure to its caller', () => {
    expect(noticeActionError(new Error('net'))).toBe(false)
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('noticeThen', () => {
  it('notices an older build, then settles as the caller’s failure value', async () => {
    await expect(Promise.reject(staleBuild()).catch(noticeThen(null))).resolves.toBeNull()
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
  })

  it('notices an ended session the same way', async () => {
    const signedOut = Promise.reject(new Error(SIGNED_OUT_ACTION_MESSAGE))
    await expect(signedOut.catch(noticeThen(null))).resolves.toBeNull()
    expect(toastError.mock.calls[0]?.[0]).toBe(SIGNED_OUT_NOTICE)
  })

  it('settles any other failure the same way, with no notice', async () => {
    const failed = { error: null }
    await expect(Promise.reject(new Error('net')).catch(noticeThen(failed))).resolves.toBe(failed)
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('noticeElse', () => {
  it('settles an older build as NOTICED once the notice shows', async () => {
    await expect(Promise.reject(staleBuild()).catch(noticeElse(null))).resolves.toBe(NOTICED)
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
  })

  it('settles an ended session as NOTICED too', async () => {
    const signedOut = Promise.reject(new Error(SIGNED_OUT_ACTION_MESSAGE))
    await expect(signedOut.catch(noticeElse(null))).resolves.toBe(NOTICED)
    expect(toastError.mock.calls[0]?.[0]).toBe(SIGNED_OUT_NOTICE)
  })

  it('settles any other failure as the given value, with no notice', async () => {
    const failed = { error: null }
    await expect(Promise.reject(new Error('net')).catch(noticeElse(failed))).resolves.toBe(failed)
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('noticeOrThrow', () => {
  it('settles an older build as NOTICED once the notice shows', async () => {
    await expect(Promise.reject(staleBuild()).catch(noticeOrThrow)).resolves.toBe(NOTICED)
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
  })

  it('settles an ended session as NOTICED too', async () => {
    const signedOut = Promise.reject(new Error(SIGNED_OUT_ACTION_MESSAGE))
    await expect(signedOut.catch(noticeOrThrow)).resolves.toBe(NOTICED)
    expect(toastError.mock.calls[0]?.[0]).toBe(SIGNED_OUT_NOTICE)
  })

  it('rethrows any other failure unchanged, with no notice', async () => {
    const failure = new Error('net')
    await expect(Promise.reject(failure).catch(noticeOrThrow)).rejects.toBe(failure)
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('noticeActionErrorEvent', () => {
  it('notices an older build that reached the window as an unhandled rejection', () => {
    noticeActionErrorEvent({ reason: staleBuild() } as PromiseRejectionEvent)
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
  })

  it('notices an older build thrown as an uncaught error', () => {
    noticeActionErrorEvent({ error: staleBuild() } as ErrorEvent)
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
  })

  it('notices an ended session no caller caught', () => {
    noticeActionErrorEvent({
      reason: new Error(SIGNED_OUT_ACTION_MESSAGE),
    } as PromiseRejectionEvent)
    expect(toastError.mock.calls[0]?.[0]).toBe(SIGNED_OUT_NOTICE)
  })

  it('ignores every other window error', () => {
    noticeActionErrorEvent({ reason: new Error('net') } as PromiseRejectionEvent)
    noticeActionErrorEvent({ error: new Error('boom') } as ErrorEvent)
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('noticeUnconfirmed', () => {
  beforeEach(() => reportBoundaryError.mockReset())

  it('settles as UNCONFIRMED with one message that claims neither saved nor not saved', () => {
    const error = new TypeError('Failed to fetch')
    expect(noticeUnconfirmed(error)).toBe(UNCONFIRMED)
    expect(toastError).toHaveBeenCalledOnce()
    expect(toastError).toHaveBeenCalledWith(
      UNCONFIRMED_NOTICE,
      expect.objectContaining({ id: UNCONFIRMED_TOAST_ID }),
    )
    expect(UNCONFIRMED_NOTICE).not.toMatch(/not saved|failed/i)
  })

  it('still reports the error', () => {
    const error = new Error('An unexpected response was received from the server.')
    noticeUnconfirmed(error)
    expect(reportBoundaryError).toHaveBeenCalledWith(
      error,
      window.location.pathname,
      expect.anything(),
    )
  })

  it.each([
    ['an older build', staleBuild(), STALE_BUILD_NOTICE],
    ['an ended session', new Error(SIGNED_OUT_ACTION_MESSAGE), SIGNED_OUT_NOTICE],
  ])('leaves %s to its own notice', (_name, error, notice) => {
    expect(noticeUnconfirmed(error)).toBe(NOTICED)
    expect(toastError).toHaveBeenCalledOnce()
    expect(toastError).toHaveBeenCalledWith(notice, expect.anything())
    expect(reportBoundaryError).not.toHaveBeenCalled()
  })
})
