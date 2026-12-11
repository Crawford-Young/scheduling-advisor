'use client'
import { subscribeToPush, unsubscribeFromPush } from '@/server/actions/push-subscriptions'

/**
 * How turning push on ended: only `subscribed` means this device can be
 * reminded. `unavailable` means the service worker never became ready.
 */
export type PushSubscribeOutcome =
  'subscribed' | 'denied' | 'unsupported' | 'unavailable' | 'failed'

/**
 * What this device can do right now, apart from the account's reminders flag:
 * `active` is permitted and subscribed; `denied` is blocked in the browser;
 * `inactive` needs a (re)subscribe; `unsupported` cannot show push at all;
 * `unavailable` has no ready service worker (none registered, or it hung).
 */
export type PushDeviceState = 'active' | 'denied' | 'inactive' | 'unsupported' | 'unavailable'

export interface PushSubscriptionControls {
  readonly isSupported: boolean
  /** Call straight from the user's tap (see the function's own note). */
  readonly subscribe: (vapidPublicKey: string) => Promise<PushSubscribeOutcome>
  /** Removes this device's subscription, if it has one; rejects when the server removal fails. */
  readonly unsubscribe: () => Promise<void>
  /** Read-only: never prompts, so it is safe to call on mount. */
  readonly deviceState: () => Promise<PushDeviceState>
}

/**
 * `navigator.serviceWorker.ready` never settles while no worker is registered
 * (the app registers it in production only), so every wait on it is capped.
 */
export const SERVICE_WORKER_READY_TIMEOUT_MS = 5_000

const BASE64_BLOCK = 4

/**
 * The VAPID public key is published base64url without padding; PushManager
 * wants its raw bytes (Safari refuses the string form).
 */
function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((BASE64_BLOCK - (value.length % BASE64_BLOCK)) % BASE64_BLOCK)
  const binary = atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

/** The ready registration, or null once SERVICE_WORKER_READY_TIMEOUT_MS runs out. */
async function readyRegistration(): Promise<ServiceWorkerRegistration | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), SERVICE_WORKER_READY_TIMEOUT_MS)
  })
  try {
    return await Promise.race([navigator.serviceWorker.ready, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export function usePushSubscription(): PushSubscriptionControls {
  const isSupported =
    typeof window !== 'undefined' &&
    !!window.PushManager &&
    !!window.Notification &&
    !!navigator.serviceWorker

  /**
   * Call straight from the user's tap: the permission prompt is the first
   * await, so it still runs inside the gesture iOS requires.
   */
  async function subscribe(vapidPublicKey: string): Promise<PushSubscribeOutcome> {
    if (!isSupported) return 'unsupported'

    const permission = await Notification.requestPermission()
    if (permission !== 'granted') return 'denied'

    try {
      const registration = await readyRegistration()
      if (!registration) return 'unavailable'
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToBytes(vapidPublicKey),
      })

      const json = subscription.toJSON()
      const saved = await subscribeToPush({
        endpoint: subscription.endpoint,
        p256dh: json.keys?.p256dh ?? '',
        auth: json.keys?.auth ?? '',
      })
      return 'data' in saved ? 'subscribed' : 'failed'
    } catch {
      return 'failed'
    }
  }

  async function deviceState(): Promise<PushDeviceState> {
    if (!isSupported) return 'unsupported'
    if (Notification.permission === 'denied') return 'denied'
    if (Notification.permission !== 'granted') return 'inactive'

    const registration = await readyRegistration()
    if (!registration) return 'unavailable'
    return (await registration.pushManager.getSubscription()) ? 'active' : 'inactive'
  }

  async function unsubscribe(): Promise<void> {
    if (!isSupported) return

    const registration = await readyRegistration()
    const subscription = await registration?.pushManager.getSubscription()
    if (!subscription) return

    await subscription.unsubscribe()
    const removed = await unsubscribeFromPush(subscription.endpoint)
    // The browser is already unsubscribed; a refused server removal is the caller's to report.
    if ('error' in removed) throw new Error('Could not remove this device from reminders')
  }

  return { isSupported, subscribe, unsubscribe, deviceState }
}
