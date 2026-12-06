'use client'
import { subscribeToPush, unsubscribeFromPush } from '@/server/actions/push-subscriptions'

/** How turning push on ended: only `subscribed` means this device can be reminded. */
export type PushSubscribeOutcome = 'subscribed' | 'denied' | 'unsupported' | 'failed'

/**
 * What this device can do right now, apart from the account's reminders flag:
 * `active` is permitted and subscribed; `denied` is blocked in the browser;
 * `inactive` needs a (re)subscribe; `unsupported` cannot show push at all.
 */
export type PushDeviceState = 'active' | 'denied' | 'inactive' | 'unsupported'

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

export function usePushSubscription() {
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
      const registration = await navigator.serviceWorker.ready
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

  /** Read-only: never prompts, so it is safe to call on mount. */
  async function deviceState(): Promise<PushDeviceState> {
    if (!isSupported) return 'unsupported'
    if (Notification.permission === 'denied') return 'denied'
    if (Notification.permission !== 'granted') return 'inactive'

    const registration = await navigator.serviceWorker.ready
    return (await registration.pushManager.getSubscription()) ? 'active' : 'inactive'
  }

  async function unsubscribe() {
    if (!isSupported) return

    const registration = await navigator.serviceWorker.ready
    const subscription = await registration.pushManager.getSubscription()
    if (!subscription) return

    await subscription.unsubscribe()
    await unsubscribeFromPush(subscription.endpoint)
  }

  return { isSupported, subscribe, unsubscribe, deviceState }
}
