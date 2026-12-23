import { vi, type Mock } from 'vitest'

export const DEVICE_ENDPOINT = 'https://push.example.com/this-device'

export interface PushBrowser {
  readonly getRegistration: Mock
  readonly getSubscription: Mock
  /** The browser's own removal of the subscription. */
  readonly unsubscribe: Mock
}

/**
 * Makes the test browser one that can push and holds a subscription. `ready`
 * stands in for `navigator.serviceWorker.ready` (at once by default).
 */
export function installPushBrowser(ready?: Promise<never>): PushBrowser {
  const unsubscribe = vi.fn().mockResolvedValue(true)
  const getSubscription = vi.fn().mockResolvedValue({ endpoint: DEVICE_ENDPOINT, unsubscribe })
  const registration = { pushManager: { getSubscription } }
  const getRegistration = vi.fn().mockResolvedValue(registration)
  Object.defineProperty(window, 'PushManager', { value: class PushManager {}, configurable: true })
  Object.defineProperty(window, 'Notification', {
    value: { permission: 'granted' },
    configurable: true,
  })
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { getRegistration, ready: ready ?? Promise.resolve(registration) },
    configurable: true,
  })
  return { getRegistration, getSubscription, unsubscribe }
}

export function removePushBrowser(): void {
  Reflect.deleteProperty(window, 'PushManager')
  Reflect.deleteProperty(window, 'Notification')
  Reflect.deleteProperty(navigator, 'serviceWorker')
}
