import { act, fireEvent, render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { redirect } from 'next/navigation'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const unsubscribeFromPush = vi.hoisted(() => vi.fn())
const subscribeToPush = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/push-subscriptions', () => ({ subscribeToPush, unsubscribeFromPush }))
const authSignOut = vi.hoisted(() => vi.fn())
vi.mock('next-auth/react', () => ({ signOut: authSignOut }))
const toastError = vi.hoisted(() => vi.fn())
const toastDismiss = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastError, dismiss: toastDismiss },
}))

import { PUSH_REMOVED_KEY } from '@/hooks/use-push-subscription'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { saveComposerDraft, takeComposerDraft } from '@/lib/chat/composer-draft'
import {
  DEVICE_ENDPOINT,
  installPushBrowser,
  removePushBrowser,
  type PushBrowser,
} from '../../../tests/mocks/push-browser'
import { PUSH_REMOVAL_TIMEOUT_MS, SIGN_OUT_TIMEOUT_MS, SignOutForm } from './sign-out-form'

/** Longest a person should wait on the removal. */
const MAX_WAIT_MS = 2_000
const SIGNED_OUT = { url: 'https://app.example.com/login' }
const FAILED_NOTICE = 'Could not sign you out. Check your connection and try again.'
const never = new Promise<never>(() => {})
const offline = new TypeError('Failed to fetch')

/** What ran, in order: the browser's removal, the server's, then the sign-out. */
const order: string[] = []
const signOutAction = vi.fn()
const assign = vi.fn()
/** The notices on screen, by the id each was given. */
const shown = new Map<number, string>()
let notices = 0

/** A browser that can push, its removal recorded in `order`. */
function pushBrowser(ready?: Promise<never>): PushBrowser {
  const browser = installPushBrowser(ready)
  browser.unsubscribe.mockImplementation(async () => {
    order.push('browser')
    return true
  })
  return browser
}

function renderForm(props: Partial<React.ComponentProps<typeof SignOutForm>> = {}) {
  return render(
    <SignOutForm action={signOutAction} className="h-10" {...props}>
      Sign out
    </SignOutForm>,
  )
}

const button = (): HTMLElement => screen.getByRole('button', { name: 'Sign out' })

/** Presses Sign out and lets every step that needs no clock run. */
async function press(times = 1): Promise<void> {
  await act(async () => {
    for (let i = 0; i < times; i += 1) fireEvent.click(button())
    await vi.advanceTimersByTimeAsync(0)
  })
}

async function wait(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms))
}

describe('SignOutForm', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    order.length = 0
    shown.clear()
    toastError.mockReset().mockImplementation((message: string) => {
      notices += 1
      shown.set(notices, message)
      return notices
    })
    // As Sonner's: without an id it would dismiss every toast in the app.
    toastDismiss.mockReset().mockImplementation((id?: number) => {
      if (id === undefined) shown.clear()
      else shown.delete(id)
    })
    assign.mockReset()
    vi.spyOn(window.location, 'assign').mockImplementation(assign)
    // As Next's client settles an action that redirected.
    signOutAction.mockReset().mockImplementation(async () => {
      order.push('sign-out')
      redirect('/login')
    })
    authSignOut.mockReset().mockImplementation(async () => {
      order.push('auth-sign-out')
      return SIGNED_OUT
    })
    unsubscribeFromPush.mockReset().mockImplementation(async () => {
      order.push('server')
      return { data: { success: true } }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    removePushBrowser()
  })

  it('removes this device from push, browser then server, before it signs out', async () => {
    pushBrowser()
    renderForm()
    await press()

    expect(order).toEqual(['browser', 'server', 'sign-out'])
    expect(unsubscribeFromPush).toHaveBeenCalledWith(DEVICE_ENDPOINT)
    expect(authSignOut).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('clears what the chat keeps while the sign-out is on its way', async () => {
    let end: () => void = () => {}
    signOutAction.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        end = resolve
      })
      redirect('/login')
    })
    renderForm()
    await press()
    // The page is still up, and Cy can still be answering on it.
    saveComposerDraft('late', 'Move my run')
    end()
    await wait(0)

    expect(takeComposerDraft('late')).toBeFalsy()
  })

  it('signs out at once in a browser that cannot push', async () => {
    renderForm()
    await press()

    expect(order).toEqual(['sign-out'])
  })

  it('signs out at once with no service worker registered, never waiting on `ready`', async () => {
    pushBrowser(never).getRegistration.mockResolvedValue(undefined)
    renderForm()
    await press()

    expect(order).toEqual(['sign-out'])
  })

  it('signs out at once when this device has no subscription', async () => {
    pushBrowser(never).getSubscription.mockResolvedValue(null)
    renderForm()
    await press()

    expect(order).toEqual(['sign-out'])
  })

  it('tells a renewal under way to stop even when this device has no subscription yet', async () => {
    window.localStorage.clear()
    pushBrowser().getSubscription.mockResolvedValue(null)
    renderForm()
    await press()

    expect(window.localStorage.getItem(PUSH_REMOVED_KEY)).not.toBeNull()
  })

  it.each<[string, (browser: PushBrowser) => void]>([
    [
      'the server refuses the removal (rate limited)',
      () => unsubscribeFromPush.mockResolvedValue({ error: 'Too many requests' }),
    ],
    ['the server removal rejects (offline)', () => unsubscribeFromPush.mockRejectedValue(offline)],
    [
      'the browser removal rejects',
      ({ unsubscribe }) => unsubscribe.mockRejectedValue(new DOMException('No', 'NetworkError')),
    ],
    [
      'the browser refuses the registration read',
      ({ getRegistration }) =>
        getRegistration.mockRejectedValue(new DOMException('Denied', 'SecurityError')),
    ],
  ])('signs out with no notice when %s', async (_why, fail) => {
    fail(pushBrowser())
    renderForm()
    await press()

    expect(signOutAction).toHaveBeenCalledTimes(1)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('still removes the server row when the browser refuses its half', async () => {
    pushBrowser().unsubscribe.mockRejectedValue(new DOMException('No', 'NetworkError'))
    renderForm()
    await press()

    expect(order).toEqual(['server', 'sign-out'])
  })

  it.each<[string, (browser: PushBrowser) => void]>([
    ['the server removal', () => unsubscribeFromPush.mockReturnValue(never)],
    ['the browser removal', ({ unsubscribe }) => unsubscribe.mockReturnValue(never)],
    ['the registration read', ({ getRegistration }) => getRegistration.mockReturnValue(never)],
  ])('stops waiting on %s at the cap, past the queue of server actions', async (_what, hang) => {
    hang(pushBrowser())
    renderForm()
    await press()
    await wait(PUSH_REMOVAL_TIMEOUT_MS - 1)
    expect(authSignOut).not.toHaveBeenCalled()

    await wait(1)

    // Next runs server actions one at a time: the sign-out action would wait on the hung removal.
    expect(signOutAction).not.toHaveBeenCalled()
    expect(authSignOut).toHaveBeenCalledExactlyOnceWith({ redirect: false, redirectTo: '/login' })
    expect(assign).toHaveBeenCalledExactlyOnceWith('/login')
  })

  it('caps the wait at about two seconds', () => {
    expect(PUSH_REMOVAL_TIMEOUT_MS).toBeLessThanOrEqual(MAX_WAIT_MS)
  })

  // next-auth/react settles the first four as if the person were signed out.
  it.each<[string, () => void]>([
    [
      'answers with an error URL',
      () =>
        authSignOut.mockResolvedValue({
          url: 'https://app.example.com/login?error=MissingCSRF',
        }),
    ],
    [
      'answers a message and no URL (429, 500)',
      () => authSignOut.mockResolvedValue({ message: 'Too many requests' }),
    ],
    ['answers nothing', () => authSignOut.mockResolvedValue(null)],
    ['answers a URL that is not one', () => authSignOut.mockResolvedValue({ url: 'http://' })],
    ['rejects', () => authSignOut.mockRejectedValue(offline)],
  ])('never shows /login when the direct sign-out %s: the action runs', async (_how, fail) => {
    pushBrowser()
    unsubscribeFromPush.mockReturnValue(never)
    fail()
    renderForm()
    await press()
    await wait(PUSH_REMOVAL_TIMEOUT_MS)

    expect(assign).not.toHaveBeenCalled()
    expect(signOutAction).toHaveBeenCalledTimes(1)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('gives up on a stalled direct sign-out, then runs the action', async () => {
    pushBrowser()
    unsubscribeFromPush.mockReturnValue(never)
    authSignOut.mockReturnValue(never)
    renderForm()
    await press()
    await wait(PUSH_REMOVAL_TIMEOUT_MS)
    await wait(SIGN_OUT_TIMEOUT_MS - 1)
    expect(signOutAction).not.toHaveBeenCalled()
    await wait(1)

    expect(signOutAction).toHaveBeenCalledTimes(1)
  })

  it.each<[string, () => void, number]>([
    ['rejects', () => signOutAction.mockRejectedValue(offline), 0],
    ['stalls', () => signOutAction.mockReturnValue(never), SIGN_OUT_TIMEOUT_MS],
  ])('signs out directly when the action %s', async (_how, fail, after) => {
    fail()
    renderForm()
    await press()
    await wait(after)

    expect(assign).toHaveBeenCalledExactlyOnceWith('/login')
    expect(toastError).not.toHaveBeenCalled()
  })

  it('stays on the page with a notice and a working button when every route fails', async () => {
    pushBrowser()
    unsubscribeFromPush.mockReturnValueOnce(never)
    authSignOut.mockResolvedValueOnce({ message: 'Too many requests' })
    // Queued behind the removal that hangs.
    signOutAction.mockReturnValueOnce(never)
    renderForm()
    await press()
    await wait(PUSH_REMOVAL_TIMEOUT_MS)
    expect(toastError).not.toHaveBeenCalled()
    await wait(SIGN_OUT_TIMEOUT_MS)

    expect(toastError).toHaveBeenCalledExactlyOnceWith(FAILED_NOTICE)
    expect(assign).not.toHaveBeenCalled()
    expect(button()).not.toHaveAttribute('aria-disabled')

    await press()
    expect(signOutAction).toHaveBeenCalledTimes(2)
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('says only that the app was updated when that is why the action failed', async () => {
    signOutAction.mockRejectedValue(new UnrecognizedActionError('Unknown action'))
    authSignOut.mockRejectedValue(offline)
    renderForm()
    await press()

    expect(toastError).toHaveBeenCalledExactlyOnceWith(STALE_BUILD_NOTICE, expect.anything())
    expect(button()).not.toHaveAttribute('aria-disabled')
  })

  it('goes to /login when a stalled direct sign-out lands after the notice', async () => {
    let land = (): void => {}
    authSignOut.mockReturnValue(
      new Promise((resolve) => {
        land = () => resolve(SIGNED_OUT)
      }),
    )
    signOutAction.mockRejectedValue(offline)
    renderForm()
    await press()
    await wait(SIGN_OUT_TIMEOUT_MS)
    expect(toastError).toHaveBeenCalledTimes(1)
    land()
    await wait(0)

    expect(assign).toHaveBeenCalledExactlyOnceWith('/login')
  })

  it('leaves it there when the action answers without a redirect', async () => {
    signOutAction.mockReset().mockResolvedValue(undefined)
    renderForm()
    await press()

    expect(signOutAction).toHaveBeenCalledOnce()
    expect(authSignOut).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('goes to the address it is given when it signs out directly', async () => {
    const signInPath = '/login?callbackUrl=%2Fevents'
    signOutAction.mockRejectedValue(offline)
    renderForm({ signInPath })
    await press()

    expect(assign).toHaveBeenCalledExactlyOnceWith(signInPath)
  })

  it('tells its page when a sign-out starts, and when it has failed', async () => {
    const onSigningOut = vi.fn()
    signOutAction.mockReturnValue(never)
    authSignOut.mockRejectedValue(offline)
    renderForm({ onSigningOut })
    expect(onSigningOut).not.toHaveBeenCalled()

    await press()
    expect(onSigningOut.mock.calls).toEqual([[true]])

    await wait(SIGN_OUT_TIMEOUT_MS)
    expect(onSigningOut.mock.calls).toEqual([[true], [false]])
  })

  describe('the notice of a failed sign-out', () => {
    /** A route that stalls until landed. */
    function stalled<T>(route: ReturnType<typeof vi.fn>, answer: () => Promise<T>): () => void {
      let land = (): void => {}
      const landed = new Promise<void>((resolve) => {
        land = resolve
      })
      route.mockImplementationOnce(() => landed.then(answer))
      return () => land()
    }
    const redirected = async (): Promise<never> => redirect('/login')

    it('goes when a new attempt starts, and leaves other toasts alone', async () => {
      signOutAction.mockRejectedValueOnce(offline)
      authSignOut.mockRejectedValueOnce(offline)
      renderForm()
      shown.set(-1, 'Another toast')
      await press()
      expect([...shown.values()]).toEqual(['Another toast', FAILED_NOTICE])

      signOutAction.mockReturnValueOnce(never)
      await press()
      expect([...shown.values()]).toEqual(['Another toast'])
    })

    describe('with a second form on the page', () => {
      function renderBoth(): (which: number) => Promise<void> {
        render(
          <>
            <SignOutForm action={signOutAction}>Sign out</SignOutForm>
            <SignOutForm action={signOutAction}>Sign out</SignOutForm>
          </>,
        )
        return async (which) => {
          fireEvent.click(screen.getAllByRole('button', { name: 'Sign out' })[which]!)
          await wait(0)
        }
      }

      it('goes when the new attempt starts from that form', async () => {
        signOutAction.mockRejectedValueOnce(offline)
        authSignOut.mockRejectedValueOnce(offline)
        const pressForm = renderBoth()
        await pressForm(0)
        expect([...shown.values()]).toEqual([FAILED_NOTICE])

        signOutAction.mockReturnValueOnce(never)
        await pressForm(1)
        expect([...shown.values()]).toEqual([])
      })

      it('never shows once the first form signed out while the second still fails', async () => {
        const land = stalled(signOutAction, redirected)
        authSignOut.mockRejectedValueOnce(offline)
        const pressForm = renderBoth()
        await pressForm(0)
        await wait(SIGN_OUT_TIMEOUT_MS)
        signOutAction.mockReturnValueOnce(never)
        authSignOut.mockRejectedValueOnce(offline)
        await pressForm(1)
        land()
        await wait(SIGN_OUT_TIMEOUT_MS)
        expect([...shown.values()]).toEqual([])
      })
    })

    it('shows for a later session, after an earlier sign-out on this page load', async () => {
      const { unmount } = renderForm()
      await press()
      unmount()

      signOutAction.mockRejectedValueOnce(offline)
      authSignOut.mockRejectedValueOnce(offline)
      renderForm()
      await press()
      expect([...shown.values()]).toEqual([FAILED_NOTICE])
    })

    it('shows again, as a new toast, when the new attempt fails too', async () => {
      signOutAction.mockRejectedValue(offline)
      authSignOut.mockRejectedValue(offline)
      renderForm()
      await press()
      const [first] = shown.keys()
      await press()

      expect([...shown.values()]).toEqual([FAILED_NOTICE])
      expect([...shown.keys()]).not.toEqual([first])
    })

    it('dismisses nothing on a first attempt', async () => {
      renderForm()
      shown.set(-1, 'Another toast')
      await press()
      expect([...shown.values()]).toEqual(['Another toast'])
    })

    it('goes when a stalled direct sign-out lands', async () => {
      const land = stalled(authSignOut, async () => SIGNED_OUT)
      signOutAction.mockRejectedValue(offline)
      renderForm()
      await press()
      await wait(SIGN_OUT_TIMEOUT_MS)
      expect([...shown.values()]).toEqual([FAILED_NOTICE])
      land()
      await wait(0)
      expect([...shown.values()]).toEqual([])
    })

    it('goes when a stalled sign-out action lands', async () => {
      const land = stalled(signOutAction, redirected)
      authSignOut.mockRejectedValue(offline)
      renderForm()
      await press()
      await wait(SIGN_OUT_TIMEOUT_MS)
      expect([...shown.values()]).toEqual([FAILED_NOTICE])
      land()
      await wait(0)
      expect([...shown.values()]).toEqual([])
    })

    it('stays when a stalled route ends without signing out', async () => {
      const land = stalled(signOutAction, () => Promise.reject(offline))
      authSignOut.mockRejectedValue(offline)
      renderForm()
      await press()
      await wait(SIGN_OUT_TIMEOUT_MS)
      land()
      await wait(0)
      expect([...shown.values()]).toEqual([FAILED_NOTICE])
    })

    it('never shows when the action lands while the direct sign-out is still failing', async () => {
      const land = stalled(signOutAction, redirected)
      authSignOut.mockReturnValue(never)
      renderForm()
      await press()
      await wait(SIGN_OUT_TIMEOUT_MS)
      land()
      await wait(SIGN_OUT_TIMEOUT_MS)
      expect([...shown.values()]).toEqual([])
    })
  })

  it('takes a double press as one, while removing and while signing out', async () => {
    const { unsubscribe } = pushBrowser()
    signOutAction.mockReturnValue(never)
    renderForm()
    await press(2)
    await press()

    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(unsubscribeFromPush).toHaveBeenCalledTimes(1)
    expect(signOutAction).toHaveBeenCalledTimes(1)
  })

  it('holds the button from the press on, keeping its focus and its classes', async () => {
    pushBrowser()
    unsubscribeFromPush.mockReturnValue(never)
    renderForm()
    button().focus()
    const { className } = button()
    expect(button()).not.toHaveAttribute('aria-disabled')
    await press()

    expect(button()).toHaveAttribute('aria-disabled', 'true')
    expect(button()).toHaveFocus()
    expect(button().className).toBe(className)
  })

  it('still signs out when the form leaves the page during the removal', async () => {
    pushBrowser()
    let finish = (): void => {}
    unsubscribeFromPush.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ data: { success: true } })
      }),
    )
    const { unmount } = renderForm()
    await press()
    unmount()
    finish()
    await wait(0)

    expect(signOutAction).toHaveBeenCalledTimes(1)
  })

  it("clears this tab's kept chat data before anything else runs", async () => {
    pushBrowser()
    unsubscribeFromPush.mockReturnValue(never)
    saveComposerDraft('conv-1', 'And on Friday?')
    renderForm()
    await press()

    expect(takeComposerDraft('conv-1')).toBeNull()
    expect(signOutAction).not.toHaveBeenCalled()
  })

  it('still signs out when storage is blocked', async () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    renderForm()
    await press()

    expect(order).toEqual(['sign-out'])
  })

  it('names an icon-only button by its label, with no accessibility violations', async () => {
    vi.useRealTimers()
    const { container } = render(
      <SignOutForm action={signOutAction} label="Sign out">
        <svg aria-hidden="true" />
      </SignOutForm>,
    )
    expect(button()).toHaveAttribute('type', 'submit')
    expect(await axe(container)).toHaveNoViolations()
  })
})
