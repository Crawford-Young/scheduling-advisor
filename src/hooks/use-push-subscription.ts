'use client'
import { subscribeToPush, unsubscribeFromPush } from '@/server/actions/push-subscriptions'
import { noticeActionError, noticeElse, noticeThen, NOTICED } from '@/lib/action-error-notice'

/**
 * How turning push on ended: only `subscribed` means this device can be
 * reminded. `unavailable` means the service worker never became ready;
 * `noticed` means the failure already showed its notice (an older build or an
 * ended session), so the caller adds no message of its own.
 */
export type PushSubscribeOutcome =
  'subscribed' | 'denied' | 'unsupported' | 'unavailable' | 'failed' | 'noticed'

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
  /** Removes this device's subscription, if it has one; rejects when either half fails. */
  readonly unsubscribe: () => Promise<void>
  /**
   * Never prompts, so it is safe to call on mount. A subscription made under
   * another VAPID key (a rotated key pair) is renewed under `vapidPublicKey`.
   */
  readonly deviceState: (vapidPublicKey: string) => Promise<PushDeviceState>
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

/** Byte-wise: the subscription's key is an ArrayBuffer, the configured one base64url. */
function sameKey(subscriptionKey: ArrayBuffer | null, vapidPublicKey: string): boolean {
  if (!subscriptionKey) return false
  const held = new Uint8Array(subscriptionKey)
  const current = base64UrlToBytes(vapidPublicKey)
  return held.length === current.length && held.every((byte, index) => byte === current[index])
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

/**
 * Subscribes this device under `vapidPublicKey`; true once the server saved it,
 * `NOTICED` when the save failed with the notice shown. An unsaved browser
 * subscription (the save refused or rejected) is dropped: kept, the next load
 * would match its key and report the device active with no row to send to.
 */
async function subscribeAndSave(
  registration: ServiceWorkerRegistration,
  vapidPublicKey: string,
): Promise<boolean | typeof NOTICED> {
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: base64UrlToBytes(vapidPublicKey),
  })

  const json = subscription.toJSON()
  const saved = await subscribeToPush({
    endpoint: subscription.endpoint,
    p256dh: json.keys?.p256dh ?? '',
    auth: json.keys?.auth ?? '',
  }).then((result) => 'data' in result, noticeElse(false))
  // A failed drop changes nothing the caller can act on: the save still failed.
  // It is retried once, because a subscription that survives reads `active` next load.
  if (saved !== true)
    await subscription.unsubscribe().catch(() => subscription.unsubscribe().catch(() => false))
  return saved
}

/**
 * The one device-state read in flight, shared by every caller: PwaBootstrap and
 * RemindersRow both read it on /settings, and two renewals at once would each
 * unsubscribe and subscribe, racing on the same browser subscription.
 */
let deviceStateInFlight: Promise<PushDeviceState> | null = null

/** Deletes this device's server row; a refusal is thrown, the caller's to report. */
async function removeRow(endpoint: string): Promise<void> {
  const removed = await unsubscribeFromPush(endpoint)
  if ('error' in removed) throw new Error('Could not remove this device from reminders')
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
      const saved = await subscribeAndSave(registration, vapidPublicKey)
      if (saved === NOTICED) return 'noticed'
      return saved ? 'subscribed' : 'failed'
    } catch (error) {
      return noticeActionError(error) ? 'noticed' : 'failed'
    }
  }

  function deviceState(vapidPublicKey: string): Promise<PushDeviceState> {
    deviceStateInFlight ??= readDeviceState(vapidPublicKey).finally(() => {
      deviceStateInFlight = null
    })
    return deviceStateInFlight
  }

  async function readDeviceState(vapidPublicKey: string): Promise<PushDeviceState> {
    if (!isSupported) return 'unsupported'
    if (Notification.permission === 'denied') return 'denied'
    if (Notification.permission !== 'granted') return 'inactive'

    const registration = await readyRegistration()
    if (!registration) return 'unavailable'
    const subscription = await registration.pushManager.getSubscription()
    if (!subscription) return 'inactive'

    try {
      if (sameKey(subscription.options.applicationServerKey, vapidPublicKey)) return 'active'
      // Made under a previous key: the push service now refuses sends to it.
      await subscription.unsubscribe()
      // Removed before the save, so a reused endpoint keeps its new row. A
      // refused or rejected removal is left as an orphan row (the server prunes
      // 404/410 rows when it sends) and must not strand the device without push.
      await unsubscribeFromPush(subscription.endpoint).catch(noticeThen(undefined))
      return (await subscribeAndSave(registration, vapidPublicKey)) === true ? 'active' : 'inactive'
    } catch (error) {
      noticeActionError(error)
      return 'inactive'
    }
  }

  async function unsubscribe(): Promise<void> {
    if (!isSupported) return

    const registration = await readyRegistration()
    const subscription = await registration?.pushManager.getSubscription()
    if (!subscription) return

    try {
      await subscription.unsubscribe()
    } finally {
      // Also when the browser refuses its half: with no row, nothing is sent here.
      await removeRow(subscription.endpoint)
    }
  }

  return { isSupported, subscribe, unsubscribe, deviceState }
}
