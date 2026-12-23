'use client'
import {
  pushDeviceStatus,
  subscribeToPush,
  unsubscribeFromPush,
} from '@/server/actions/push-subscriptions'
import { noticeActionError, noticeElse, noticeThen, NOTICED } from '@/lib/action-error-notice'
import { UNSUPPORTED_PUSH_SERVICE } from '@/lib/push-endpoint'

/**
 * How turning push on ended: only `subscribed` means this device can be
 * reminded. `unsupported` means the browser has no push, or uses a push service
 * the server does not send to (src/lib/push-endpoint.ts). `unavailable` means
 * the service worker never became ready; `noticed` means the failure already
 * showed its notice (an older build or an ended session), so the caller adds no
 * message of its own.
 */
export type PushSubscribeOutcome =
  'subscribed' | 'denied' | 'unsupported' | 'unavailable' | 'failed' | 'noticed'

/**
 * What this device can do right now, apart from the account's reminders flag:
 * `active` is permitted, subscribed and, unless the server could not say,
 * saved for the signed-in person; `denied` is blocked in the browser;
 * `inactive` needs a (re)subscribe; `unsupported` cannot show push at all, or
 * its renewal was refused because the server does not send to its push service;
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
   * another VAPID key (a rotated key pair) is renewed under `vapidPublicKey`. One
   * the server has not saved for the signed-in person is dropped, and renewed
   * when their reminders are on; with no answer from the server it is left alone.
   */
  readonly deviceState: (vapidPublicKey: string) => Promise<PushDeviceState>
}

/**
 * `navigator.serviceWorker.ready` never settles while no worker is registered
 * (the app registers it in production only), so every wait on it is capped.
 */
export const SERVICE_WORKER_READY_TIMEOUT_MS = 5_000

/** The longest the server's word on this device's row is waited for; a later one is not used. */
export const DEVICE_CHECK_TIMEOUT_MS = 5_000

/** The Web Lock that `exclusively` takes. */
export const PUSH_LOCK = 'push-subscription'
/** The longest `unsubscribe` waits for PUSH_LOCK: half of what a sign-out gives it. */
export const UNSUBSCRIBE_LOCK_WAIT_MS = 1_000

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

/** `work`'s answer, or null once `ms` runs out; `work` itself runs on. */
async function inTime<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Runs `work` while no other tab, nor this one, changes the browser's push
 * subscription. Otherwise a tap that has subscribed but not saved yet looks, to
 * a `deviceState` elsewhere, like a subscription the server has no row for.
 * After `maxWaitMs` it runs anyway, as it does in a browser without Web Locks.
 */
async function exclusively<T>(work: () => Promise<T>, maxWaitMs?: number): Promise<T> {
  if (!navigator.locks) return work()
  const wait = new AbortController()
  const timer = maxWaitMs === undefined ? undefined : setTimeout(() => wait.abort(), maxWaitMs)
  try {
    return await navigator.locks.request(PUSH_LOCK, { signal: wait.signal }, () => {
      clearTimeout(timer)
      return work()
    })
  } catch (error) {
    // Aborted only while still waiting, so `work` has not run.
    if (!wait.signal.aborted) throw error
    return work()
  }
}

/** The ready registration, or null once SERVICE_WORKER_READY_TIMEOUT_MS runs out. */
function readyRegistration(): Promise<ServiceWorkerRegistration | null> {
  return inTime(navigator.serviceWorker.ready, SERVICE_WORKER_READY_TIMEOUT_MS)
}

type PushDeviceStatus = NonNullable<Awaited<ReturnType<typeof pushDeviceStatus>>['data']>

/** The server's word on `endpoint`, or null when it gave none: refused, failed or too slow. */
async function deviceStatus(endpoint: string): Promise<PushDeviceStatus | null> {
  const answer = await inTime(
    pushDeviceStatus(endpoint).catch(noticeThen(null)),
    DEVICE_CHECK_TIMEOUT_MS,
  )
  return answer?.data ?? null
}

/** How saving a new browser subscription ended; `NOTICED` when it failed with the notice shown. */
type SaveOutcome = 'subscribed' | 'unsupported' | 'failed' | typeof NOTICED

function saveOutcome(result: Awaited<ReturnType<typeof subscribeToPush>>): SaveOutcome {
  if ('data' in result) return 'subscribed'
  return result.error === UNSUPPORTED_PUSH_SERVICE ? 'unsupported' : 'failed'
}

/**
 * Subscribes this device under `vapidPublicKey` and saves it. An unsaved browser
 * subscription (the save refused or rejected) is dropped: kept, it
 * would look subscribed until a load that reaches the server finds it has no row.
 */
async function subscribeAndSave(
  registration: ServiceWorkerRegistration,
  vapidPublicKey: string,
): Promise<SaveOutcome> {
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: base64UrlToBytes(vapidPublicKey),
  })

  const json = subscription.toJSON()
  const saved = await subscribeToPush({
    endpoint: subscription.endpoint,
    p256dh: json.keys?.p256dh ?? '',
    auth: json.keys?.auth ?? '',
  }).then(saveOutcome, noticeElse('failed' as const))
  // A failed drop changes nothing the caller can act on: the save still failed.
  // It is retried once, so the next load has nothing to put right.
  if (saved !== 'subscribed')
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

/** Removes this device's subscription, if it has one: the browser's half, then the server row. */
async function removeSubscription(registration: ServiceWorkerRegistration): Promise<void> {
  const subscription = await registration.pushManager.getSubscription()
  if (!subscription) return

  try {
    await subscription.unsubscribe()
  } finally {
    // Also when the browser refuses its half: with no row, nothing is sent here.
    await removeRow(subscription.endpoint)
  }
}

/** What the browser holds, checked against the key and the server's row, renewed if need be. */
async function checkedState(
  registration: ServiceWorkerRegistration,
  vapidPublicKey: string,
): Promise<PushDeviceState> {
  const subscription = await registration.pushManager.getSubscription()
  if (!subscription) return 'inactive'

  try {
    if (sameKey(subscription.options.applicationServerKey, vapidPublicKey)) {
      const status = await deviceStatus(subscription.endpoint)
      // Dropped only on a plain "not saved": with no answer, nothing changes.
      if (!status || status.saved) return 'active'
      // No row to send to, so its endpoint may be dead, or saved for someone
      // else who used this browser.
      await subscription.unsubscribe()
      if (!status.remindersEnabled) return 'inactive'
    } else {
      // Made under a previous key: the push service now refuses sends to it.
      await subscription.unsubscribe()
      // Removed before the save, so a reused endpoint keeps its new row. A
      // refused or rejected removal is left as an orphan row (the server prunes
      // 404/410 rows when it sends) and must not strand the device without push.
      await unsubscribeFromPush(subscription.endpoint).catch(noticeThen(undefined))
    }
    const saved = await subscribeAndSave(registration, vapidPublicKey)
    if (saved === 'unsupported') return 'unsupported'
    return saved === 'subscribed' ? 'active' : 'inactive'
  } catch (error) {
    noticeActionError(error)
    return 'inactive'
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
      const saved = await exclusively(() => subscribeAndSave(registration, vapidPublicKey))
      return saved === NOTICED ? 'noticed' : saved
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
    return exclusively(() => checkedState(registration, vapidPublicKey))
  }

  async function unsubscribe(): Promise<void> {
    if (!isSupported) return

    const registration = await readyRegistration()
    if (!registration) return
    // Capped: a sign-out waits on this.
    await exclusively(() => removeSubscription(registration), UNSUBSCRIBE_LOCK_WAIT_MS)
  }

  return { isSupported, subscribe, unsubscribe, deviceState }
}
