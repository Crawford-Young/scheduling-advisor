import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', () => ({ toast: { error: toastError } }))

import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

import {
  NEW_TAB_LINE,
  noticeSignedOut,
  SIGN_IN_AGAIN_LABEL,
  SIGNED_OUT_NOTICE,
  SIGNED_OUT_TOAST_ID,
} from './signed-out-notice'

interface ToastOptions {
  readonly onDismiss: () => void
  readonly id: string
  readonly duration: number
  readonly description?: string
  readonly action: { readonly label: string; readonly onClick: (event: unknown) => void }
}

/** The notice as it stands: showing it again under its id replaces it. */
function shownOptions(): ToastOptions {
  return toastError.mock.lastCall?.[1] as ToastOptions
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

describe('noticeSignedOut over a dialog', () => {
  let assign: MockInstance<typeof window.location.assign>
  let open: MockInstance<typeof window.open>

  /** What a Radix dialog leaves in the page: its content, and a page that takes no presses if modal. */
  function openDialog(role: 'dialog' | 'alertdialog', { modal = true } = {}): void {
    document.body.innerHTML = `<div role="${role}" data-state="open"></div>`
    document.body.style.pointerEvents = modal ? 'none' : ''
  }

  function closeDialog(): void {
    document.body.innerHTML = ''
    document.body.style.pointerEvents = ''
  }

  beforeEach(() => {
    assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    open = vi.spyOn(window, 'open').mockReturnValue(null)
    window.history.replaceState(null, '', '/calendar?view=day')
  })

  afterEach(() => {
    closeDialog()
    assign.mockRestore()
    open.mockRestore()
    window.history.replaceState(null, '', '/')
  })

  const LOGIN = '/login?callbackUrl=%2Fcalendar%3Fview%3Dday'

  function expectNewTab(): void {
    expect(open).toHaveBeenCalledExactlyOnceWith(LOGIN, '_blank', 'noopener')
    expect(assign).not.toHaveBeenCalled()
  }

  it.each(['dialog', 'alertdialog'] as const)(
    'opens the login page in a new tab over a modal %s, and says so',
    (role) => {
      openDialog(role)
      noticeSignedOut(new Error(SIGNED_OUT_ACTION_MESSAGE))
      expect(NEW_TAB_LINE).toBe('It opens in a new tab, so what you typed stays here.')
      expect(shownOptions().description).toBe(NEW_TAB_LINE)
      expect(open).not.toHaveBeenCalled()
      shownOptions().action.onClick({ type: 'click' })
      expectNewTab()
    },
  )

  /** The page's own changes are reported a microtask later. */
  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  // The calendar closes its form while a save runs and opens it again when it fails.
  it('names the new tab once a dialog opens after the notice', async () => {
    noticeSignedOut(new Error(SIGNED_OUT_ACTION_MESSAGE))
    expect(shownOptions().description).toBeUndefined()

    openDialog('dialog')
    await settled()
    expect(toastError).toHaveBeenCalledTimes(2)
    expect(shownOptions()).toMatchObject({ id: SIGNED_OUT_TOAST_ID, description: NEW_TAB_LINE })
    shownOptions().action.onClick({ type: 'click' })
    expectNewTab()
  })

  it('goes back to the plain notice once the dialog closes', async () => {
    openDialog('dialog')
    noticeSignedOut(new Error(SIGNED_OUT_ACTION_MESSAGE))
    closeDialog()
    await settled()
    expect(shownOptions()).toHaveProperty('description', undefined)
    shownOptions().action.onClick({ type: 'click' })
    expect(assign).toHaveBeenCalledExactlyOnceWith(LOGIN)
    expect(open).not.toHaveBeenCalled()
  })

  it('is not shown again for a change that opens or closes no dialog', async () => {
    noticeSignedOut(new Error(SIGNED_OUT_ACTION_MESSAGE))
    document.body.style.pointerEvents = 'none'
    await settled()
    expect(toastError).toHaveBeenCalledOnce()
  })

  it.each([
    ['put away', () => shownOptions().onDismiss()],
    ['answered', () => shownOptions().action.onClick({ type: 'click' })],
  ])('stays away once %s, whatever opens later', async (_, leave) => {
    noticeSignedOut(new Error(SIGNED_OUT_ACTION_MESSAGE))
    leave()
    openDialog('dialog')
    await settled()
    expect(toastError).toHaveBeenCalledOnce()
  })

  it.each([
    ['no dialog', () => {}],
    ['a panel that leaves the page usable', () => openDialog('dialog', { modal: false })],
    [
      'an open menu',
      () => {
        document.body.style.pointerEvents = 'none'
      },
    ],
  ])('leaves the page as before with %s, and names no new tab', (_, arrange) => {
    arrange()
    noticeSignedOut(new Error(SIGNED_OUT_ACTION_MESSAGE))
    // Sent even when empty: a notice shown again keeps any field it is not given.
    expect(shownOptions()).toHaveProperty('description', undefined)
    shownOptions().action.onClick({ type: 'click' })
    expect(assign).toHaveBeenCalledExactlyOnceWith(LOGIN)
    expect(open).not.toHaveBeenCalled()
  })
})
