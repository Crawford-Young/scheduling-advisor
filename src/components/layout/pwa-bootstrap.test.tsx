import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const listenForInstallPrompt = vi.hoisted(() => vi.fn())
vi.mock('@/lib/install-prompt', () => ({ listenForInstallPrompt }))
const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError }))
const subscribeToPush = vi.hoisted(() => vi.fn())
const unsubscribeFromPush = vi.hoisted(() => vi.fn())
const pushDeviceStatus = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/push-subscriptions', () => ({
  subscribeToPush,
  unsubscribeFromPush,
  pushDeviceStatus,
}))

import { PwaBootstrap } from './pwa-bootstrap'

const register = vi.fn()
const getSubscription = vi.fn()
const pushSubscribe = vi.fn()

// base64url of the bytes 0x04 0x01 0x02 0xfe 0xff: a stand-in VAPID public key.
const VAPID_KEY = 'BAEC_v8'
const VAPID_KEY_BYTES = new Uint8Array([0x04, 0x01, 0x02, 0xfe, 0xff])
const OLD_KEY_BYTES = new Uint8Array([0x04, 0x09, 0x08, 0x07, 0x06])
const OLD_ENDPOINT = 'https://push.example.com/old'

function browser({ secure = true, worker = true } = {}): void {
  Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true })
  if (worker) {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        register,
        ready: Promise.resolve({ pushManager: { getSubscription, subscribe: pushSubscribe } }),
      },
      configurable: true,
    })
  }
}

/** A browser that can push, with `permission` and, optionally, a subscription under `key`. */
function pushBrowser(
  permission: NotificationPermission,
  key: Uint8Array | null,
): { readonly unsubscribe: ReturnType<typeof vi.fn> } {
  browser()
  Object.defineProperty(window, 'PushManager', { value: class PushManager {}, configurable: true })
  Object.defineProperty(window, 'Notification', { value: { permission }, configurable: true })
  const unsubscribe = vi.fn().mockResolvedValue(true)
  getSubscription.mockResolvedValue(
    key && {
      endpoint: OLD_ENDPOINT,
      options: { userVisibleOnly: true, applicationServerKey: key.slice().buffer },
      unsubscribe,
    },
  )
  return { unsubscribe }
}

describe('PwaBootstrap', () => {
  beforeEach(() => {
    register.mockReset().mockResolvedValue({})
    listenForInstallPrompt.mockReset()
    reportError.mockReset()
    getSubscription.mockReset().mockResolvedValue(null)
    pushSubscribe.mockReset().mockResolvedValue({
      endpoint: 'https://push.example.com/new',
      toJSON: () => ({ keys: { p256dh: 'key123', auth: 'auth456' } }),
      unsubscribe: vi.fn(),
    })
    subscribeToPush.mockReset().mockResolvedValue({ data: {} })
    unsubscribeFromPush.mockReset().mockResolvedValue({ data: { success: true } })
    pushDeviceStatus
      .mockReset()
      .mockResolvedValue({ data: { saved: true, remindersEnabled: true } })
    vi.stubEnv('NODE_ENV', 'production')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    Reflect.deleteProperty(window, 'isSecureContext')
    Reflect.deleteProperty(window, 'PushManager')
    Reflect.deleteProperty(window, 'Notification')
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it('renders nothing', () => {
    browser()
    const { container } = render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('starts catching the install prompt for Settings', () => {
    browser()
    render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)
    expect(listenForInstallPrompt).toHaveBeenCalled()
  })

  it('registers the push worker for the whole site, never from the HTTP cache', () => {
    browser()
    render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/', updateViaCache: 'none' })
  })

  it('does not register outside a production build', () => {
    vi.stubEnv('NODE_ENV', 'development')
    browser()
    render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)
    expect(register).not.toHaveBeenCalled()
    expect(listenForInstallPrompt).toHaveBeenCalled()
  })

  it('does not register on an insecure origin', () => {
    browser({ secure: false })
    render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)
    expect(register).not.toHaveBeenCalled()
  })

  it('does not register where the browser has no service workers', () => {
    browser({ worker: false })
    render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)
    expect(register).not.toHaveBeenCalled()
  })

  it('reports a failed registration instead of throwing', async () => {
    const failure = new Error('register failed')
    register.mockRejectedValue(failure)
    browser()
    render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)
    await waitFor(() => expect(reportError).toHaveBeenCalledWith(failure))
  })

  describe('putting a subscription right', () => {
    it('re-subscribes under the current key and swaps the stored row', async () => {
      const old = pushBrowser('granted', OLD_KEY_BYTES)
      render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)

      await waitFor(() => expect(subscribeToPush).toHaveBeenCalled())
      expect(old.unsubscribe).toHaveBeenCalledTimes(1)
      expect(unsubscribeFromPush).toHaveBeenCalledWith(OLD_ENDPOINT)
      expect(pushSubscribe).toHaveBeenCalledWith({
        userVisibleOnly: true,
        applicationServerKey: VAPID_KEY_BYTES,
      })
      expect(subscribeToPush).toHaveBeenCalledWith({
        endpoint: 'https://push.example.com/new',
        p256dh: 'key123',
        auth: 'auth456',
      })
    })

    it('replaces a subscription under the current key that the server has not saved', async () => {
      const unsaved = pushBrowser('granted', VAPID_KEY_BYTES)
      pushDeviceStatus.mockResolvedValue({ data: { saved: false, remindersEnabled: true } })
      render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)

      await waitFor(() => expect(subscribeToPush).toHaveBeenCalled())
      expect(unsaved.unsubscribe).toHaveBeenCalledTimes(1)
      expect(subscribeToPush).toHaveBeenCalledWith({
        endpoint: 'https://push.example.com/new',
        p256dh: 'key123',
        auth: 'auth456',
      })
    })

    it('only checks the saved row while the key still matches', async () => {
      const current = pushBrowser('granted', VAPID_KEY_BYTES)
      render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)

      await waitFor(() => expect(pushDeviceStatus).toHaveBeenCalledWith(OLD_ENDPOINT))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(current.unsubscribe).not.toHaveBeenCalled()
      expect(pushSubscribe).not.toHaveBeenCalled()
      expect(subscribeToPush).not.toHaveBeenCalled()
      expect(unsubscribeFromPush).not.toHaveBeenCalled()
    })

    it('does nothing for a browser with no push subscription (never opted in)', async () => {
      pushBrowser('granted', null)
      render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)

      await waitFor(() => expect(getSubscription).toHaveBeenCalled())
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(pushSubscribe).not.toHaveBeenCalled()
      expect(subscribeToPush).not.toHaveBeenCalled()
      expect(unsubscribeFromPush).not.toHaveBeenCalled()
      expect(pushDeviceStatus).not.toHaveBeenCalled()
    })

    it.each(['default', 'denied'] as const)(
      'does nothing once notification permission is %s',
      async (permission) => {
        const old = pushBrowser(permission, OLD_KEY_BYTES)
        render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)

        await waitFor(() => expect(register).toHaveBeenCalled())
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(getSubscription).not.toHaveBeenCalled()
        expect(old.unsubscribe).not.toHaveBeenCalled()
        expect(pushSubscribe).not.toHaveBeenCalled()
        expect(subscribeToPush).not.toHaveBeenCalled()
      },
    )

    it('does not check outside a production build, where no worker is registered', async () => {
      vi.stubEnv('NODE_ENV', 'development')
      pushBrowser('granted', OLD_KEY_BYTES)
      render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)

      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(getSubscription).not.toHaveBeenCalled()
      expect(subscribeToPush).not.toHaveBeenCalled()
    })

    it('reports a failed check instead of throwing', async () => {
      pushBrowser('granted', OLD_KEY_BYTES)
      const failure = new Error('getSubscription failed')
      getSubscription.mockRejectedValue(failure)
      render(<PwaBootstrap vapidPublicKey={VAPID_KEY} />)

      await waitFor(() => expect(reportError).toHaveBeenCalledWith(failure))
    })
  })
})
