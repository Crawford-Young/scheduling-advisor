import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PushDeviceState, PushSubscribeOutcome } from '@/hooks/use-push-subscription'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UNSUPPORTED_PUSH_SERVICE } from '@/lib/push-endpoint'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

const subscribe = vi.hoisted(() => vi.fn<(key: string) => Promise<PushSubscribeOutcome>>())
const deviceState = vi.hoisted(() => vi.fn<(vapidPublicKey: string) => Promise<PushDeviceState>>())
const unsubscribe = vi.hoisted(() => vi.fn<() => Promise<void>>())
/** Set by a test to drive the real hook, so its own save step runs. */
const hook = vi.hoisted(() => ({ real: false }))
vi.mock('@/hooks/use-push-subscription', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-push-subscription')>()
  return {
    usePushSubscription: () =>
      hook.real
        ? actual.usePushSubscription()
        : { isSupported: true, subscribe, unsubscribe, deviceState },
  }
})
const subscribeToPush = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/push-subscriptions', () => ({
  subscribeToPush,
  unsubscribeFromPush: vi.fn(),
}))
const setRemindersEnabled = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/calendar-prefs', () => ({ setRemindersEnabled }))
const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError }))
const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastError },
}))

import { RemindersRow } from './reminders-row'

const VAPID_KEY = 'BAEC_v8'
const DENIED = 'Notifications are blocked for Cybond. Allow them in your settings, then try again.'
const UNSUPPORTED =
  "This browser can't show reminders. On iPhone, add Cybond to your Home Screen first."
const UNAVAILABLE = /can't reach this browser's notifications/i
const ON_ERROR = "Couldn't turn on reminders. Try again."
const OFF_ERROR = "Couldn't turn off reminders. Try again."

function renderRow(initialEnabled = false): void {
  render(<RemindersRow initialEnabled={initialEnabled} vapidPublicKey={VAPID_KEY} />)
}

function reminderSwitch(): HTMLElement {
  return screen.getByRole('switch', { name: 'Reminders' })
}

describe('RemindersRow', () => {
  beforeEach(() => {
    subscribe.mockReset().mockResolvedValue('subscribed')
    deviceState.mockReset().mockResolvedValue('active')
    unsubscribe.mockReset().mockResolvedValue(undefined)
    setRemindersEnabled.mockReset().mockResolvedValue({ data: { remindersEnabled: true } })
    reportError.mockReset()
    toastError.mockReset()
  })
  afterEach(() => {
    document.documentElement.className = ''
    hook.real = false
    vi.unstubAllGlobals()
  })

  it('shows the saved state', () => {
    renderRow(true)
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true')
  })

  // The switch is the ACCOUNT flag: it reads On whatever this device can do,
  // so turning reminders off always works from here; the hint covers the device.
  describe('when the account flag is on but this device is not set up', () => {
    const NOT_HERE = /not on this device/i

    it.each<[PushDeviceState]>([['inactive'], ['denied'], ['unsupported'], ['unavailable']])(
      'keeps the switch On with a device hint (%s)',
      async (state) => {
        deviceState.mockResolvedValue(state)
        renderRow(true)

        await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent(/^$/))
        expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true')
        expect(setRemindersEnabled).not.toHaveBeenCalled()
      },
    )

    it('explains a missing subscription, blocked permission and no support differently', async () => {
      deviceState.mockResolvedValue('inactive')
      const { unmount } = render(<RemindersRow initialEnabled vapidPublicKey={VAPID_KEY} />)
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(NOT_HERE))
      expect(screen.getByRole('status')).toHaveTextContent(/turn them off and on again/i)
      unmount()

      deviceState.mockResolvedValue('denied')
      const second = render(<RemindersRow initialEnabled vapidPublicKey={VAPID_KEY} />)
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(DENIED))
      second.unmount()

      deviceState.mockResolvedValue('unsupported')
      const third = render(<RemindersRow initialEnabled vapidPublicKey={VAPID_KEY} />)
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(UNSUPPORTED))
      third.unmount()

      deviceState.mockResolvedValue('unavailable')
      render(<RemindersRow initialEnabled vapidPublicKey={VAPID_KEY} />)
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(UNAVAILABLE))
    })

    it.each<[PushDeviceState]>([['inactive'], ['denied'], ['unsupported'], ['unavailable']])(
      'turning it off from here clears the account flag and the hint (%s)',
      async (state) => {
        deviceState.mockResolvedValue(state)
        setRemindersEnabled.mockResolvedValue({ data: { remindersEnabled: false } })
        renderRow(true)
        await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent(/^$/))

        await userEvent.click(reminderSwitch())

        await waitFor(() => expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false'))
        expect(setRemindersEnabled).toHaveBeenCalledWith({ enabled: false })
        expect(subscribe).not.toHaveBeenCalled()
        expect(screen.getByRole('status')).toHaveTextContent(/^$/)
      },
    )

    it('turning it back on subscribes this device and saves the flag', async () => {
      deviceState.mockResolvedValue('inactive')
      setRemindersEnabled.mockResolvedValueOnce({ data: { remindersEnabled: false } })
      renderRow(true)
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(NOT_HERE))

      await userEvent.click(reminderSwitch())
      await waitFor(() => expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false'))
      await userEvent.click(reminderSwitch())

      await waitFor(() => expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true'))
      expect(subscribe).toHaveBeenCalledWith(VAPID_KEY)
      expect(setRemindersEnabled).toHaveBeenLastCalledWith({ enabled: true })
      expect(screen.getByRole('status')).toHaveTextContent(/^$/)
    })
  })

  it('stays On while the device state is still loading, and when it is active', async () => {
    renderRow(true)
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true')
    // The current key goes along, so a subscription under a rotated key is renewed.
    await waitFor(() => expect(deviceState).toHaveBeenCalledWith(VAPID_KEY))
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true')
  })

  it('drops a device state that arrives after the row is gone', async () => {
    let finish: (state: PushDeviceState) => void = () => {}
    deviceState.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const { unmount } = render(<RemindersRow initialEnabled vapidPublicKey={VAPID_KEY} />)
    unmount()

    finish('denied')
    await Promise.resolve()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(reportError).not.toHaveBeenCalled()
  })

  it('does not read the device state when the flag is off', () => {
    renderRow(false)
    expect(deviceState).not.toHaveBeenCalled()
  })

  it('reports a failing device-state read and keeps the saved state', async () => {
    const failure = new Error('sw')
    deviceState.mockRejectedValue(failure)
    renderRow(true)

    await waitFor(() => expect(reportError).toHaveBeenCalledWith(failure))
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true')
  })

  it('turning on subscribes this device first, then saves the flag', async () => {
    renderRow()
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true'))
    expect(subscribe).toHaveBeenCalledWith(VAPID_KEY)
    expect(setRemindersEnabled).toHaveBeenCalledWith({ enabled: true })
    expect(subscribe.mock.invocationCallOrder[0]).toBeLessThan(
      setRemindersEnabled.mock.invocationCallOrder[0]!,
    )
    expect(screen.getByRole('status')).toHaveTextContent('')
  })

  it.each<[PushSubscribeOutcome, string | RegExp]>([
    ['denied', DENIED],
    ['unsupported', UNSUPPORTED],
    ['unavailable', UNAVAILABLE],
    ['failed', ON_ERROR],
  ])('when subscribing ends %s it says why and leaves the flag off', async (outcome, message) => {
    subscribe.mockResolvedValue(outcome)
    renderRow()
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(message))
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(setRemindersEnabled).not.toHaveBeenCalled()
  })

  it('leaves the switch off when saving the flag fails', async () => {
    setRemindersEnabled.mockResolvedValue({ error: 'Too many requests' })
    renderRow()
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(ON_ERROR))
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false')
  })

  it('turning off clears the server flag, then unsubscribes this device', async () => {
    setRemindersEnabled.mockResolvedValue({ data: { remindersEnabled: false } })
    renderRow(true)
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false'))
    expect(setRemindersEnabled).toHaveBeenCalledWith({ enabled: false })
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(setRemindersEnabled.mock.invocationCallOrder[0]).toBeLessThan(
      unsubscribe.mock.invocationCallOrder[0]!,
    )
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('stays on, keeps the device subscribed and says so when turning off fails', async () => {
    setRemindersEnabled.mockResolvedValue({ error: 'Too many requests' })
    renderRow(true)
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(OFF_ERROR))
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true')
    expect(unsubscribe).not.toHaveBeenCalled()
  })

  it('still reads Off once the flag is cleared when unsubscribing this device fails', async () => {
    const failure = new Error('push service')
    setRemindersEnabled.mockResolvedValue({ data: { remindersEnabled: false } })
    unsubscribe.mockRejectedValue(failure)
    renderRow(true)
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(reportError).toHaveBeenCalledWith(failure))
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(reminderSwitch()).toHaveAttribute('aria-disabled', 'false')
    expect(screen.getByRole('status')).toHaveTextContent(/^$/)
  })

  it('shows only the reload notice when the device removal is from an older build (cybond-specs#49)', async () => {
    const failure = new UnrecognizedActionError('Server Action not found')
    setRemindersEnabled.mockResolvedValue({ data: { remindersEnabled: false } })
    unsubscribe.mockRejectedValue(failure)
    renderRow(true)
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    expect(reportError).toHaveBeenCalledWith(failure)
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('status')).toHaveTextContent(/^$/)
  })

  it('reports a thrown action and shows the error instead of crashing', async () => {
    const failure = new Error('network')
    setRemindersEnabled.mockRejectedValue(failure)
    renderRow()
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(ON_ERROR))
    expect(reportError).toHaveBeenCalledWith(failure)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('says the app was updated instead of "Try again" when the tab runs an older build (cybond-specs#49)', async () => {
    const failure = new UnrecognizedActionError('Server Action not found')
    setRemindersEnabled.mockRejectedValue(failure)
    renderRow()
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    expect(reportError).toHaveBeenCalledWith(failure)
    expect(screen.queryByText(ON_ERROR)).toBeNull()
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false')
  })

  /** The real hook over a granted browser; returns the drop of the subscription it hands out. */
  function realHook(): ReturnType<typeof vi.fn> {
    hook.real = true
    const dropped = vi.fn().mockResolvedValue(true)
    const fresh = {
      endpoint: 'https://push.example.com/new',
      toJSON: () => ({ keys: { p256dh: 'key', auth: 'auth' } }),
      unsubscribe: dropped,
    }
    const registration = { pushManager: { subscribe: vi.fn().mockResolvedValue(fresh) } }
    vi.stubGlobal('PushManager', class {})
    vi.stubGlobal('Notification', { requestPermission: vi.fn().mockResolvedValue('granted') })
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve(registration) } })
    return dropped
  }

  it('shows only the reload notice when the subscription save is from an older build (cybond-specs#49)', async () => {
    const dropped = realHook()
    subscribeToPush.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    renderRow()
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    await waitFor(() => expect(reminderSwitch()).toHaveAttribute('aria-disabled', 'false'))
    expect(screen.queryByText(ON_ERROR)).toBeNull()
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(dropped).toHaveBeenCalledTimes(1)
    expect(setRemindersEnabled).not.toHaveBeenCalled()
  })

  it("says this browser can't when the server refuses its push service", async () => {
    const dropped = realHook()
    subscribeToPush.mockResolvedValue({ error: UNSUPPORTED_PUSH_SERVICE })
    renderRow()
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(UNSUPPORTED))
    expect(reminderSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(dropped).toHaveBeenCalledTimes(1)
    expect(setRemindersEnabled).not.toHaveBeenCalled()
  })

  it('clears an old message on the next try', async () => {
    subscribe.mockResolvedValueOnce('denied')
    renderRow()
    await userEvent.click(reminderSwitch())
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(DENIED))

    await userEvent.click(reminderSwitch())
    await waitFor(() => expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByRole('status')).toHaveTextContent('')
  })

  it('ignores a second tap while a change is saving', async () => {
    let finish: (value: PushSubscribeOutcome) => void = () => {}
    subscribe.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    renderRow()
    await userEvent.click(reminderSwitch())
    expect(reminderSwitch()).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(reminderSwitch())
    expect(subscribe).toHaveBeenCalledTimes(1)

    finish('subscribed')
    await waitFor(() => expect(reminderSwitch()).toHaveAttribute('aria-checked', 'true'))
    expect(reminderSwitch()).toHaveAttribute('aria-disabled', 'false')
  })

  // The live region must exist before its text appears, but while empty it
  // must not add the Row's wrapped-line gap under the switch.
  it('keeps the empty status region out of the row layout until it has text', async () => {
    subscribe.mockResolvedValue('denied')
    renderRow()
    const status = screen.getByRole('status')
    const rowLine = reminderSwitch().parentElement!

    expect(status).toHaveTextContent(/^$/)
    expect(status).toHaveClass('sr-only')
    expect(rowLine).not.toContainElement(status)

    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(DENIED))
    expect(screen.getByRole('status')).toBe(status)
    expect(status).not.toHaveClass('sr-only')
    expect(rowLine).not.toContainElement(status)
  })

  it('ties the switch to its description and to the message', async () => {
    subscribe.mockResolvedValue('denied')
    renderRow()
    await userEvent.click(reminderSwitch())

    await waitFor(() => expect(reminderSwitch()).toHaveAccessibleDescription(/blocked/))
    expect(reminderSwitch()).toHaveAccessibleDescription(/before events with a reminder/)
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    subscribe.mockResolvedValue('denied')
    const { container } = render(<RemindersRow initialEnabled={false} vapidPublicKey={VAPID_KEY} />)
    await userEvent.click(reminderSwitch())
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(DENIED))
    expect(await axe(container)).toHaveNoViolations()
  })
})
