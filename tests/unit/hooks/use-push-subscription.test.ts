import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { UNSUPPORTED_PUSH_SERVICE } from '@/lib/push-endpoint'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import {
  DEVICE_CHECK_TIMEOUT_MS,
  dropDeviceSubscription,
  PUSH_LOCK,
  SERVICE_WORKER_READY_TIMEOUT_MS,
  SUBSCRIBE_LOCK_WAIT_MS,
  UNSUBSCRIBE_LOCK_WAIT_MS,
  usePushSubscription,
  type PushSubscriptionControls,
} from '@/hooks/use-push-subscription'
import { installWebLocks, removeWebLocks } from '../../mocks/web-locks'

const SAVED = { data: { saved: true, remindersEnabled: true } }
const NOT_SAVED = { data: { saved: false, remindersEnabled: true } }
const NOT_SAVED_REMINDERS_OFF = { data: { saved: false, remindersEnabled: false } }

const { mockSubscribeToPush, mockUnsubscribeFromPush, mockPushDeviceStatus } = vi.hoisted(() => ({
  mockSubscribeToPush: vi
    .fn()
    .mockResolvedValue({ data: { endpoint: 'https://push.example.com' } }),
  mockUnsubscribeFromPush: vi.fn().mockResolvedValue({ data: { success: true } }),
  mockPushDeviceStatus: vi.fn(),
}))

const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastError },
}))

vi.mock('@/server/actions/push-subscriptions', () => ({
  subscribeToPush: mockSubscribeToPush,
  unsubscribeFromPush: mockUnsubscribeFromPush,
  pushDeviceStatus: mockPushDeviceStatus,
}))

// base64url (no padding) of the bytes 0x04 0x01 0x02 0xfe 0xff — a stand-in
// for the 65-byte P-256 public key in NEXT_PUBLIC_VAPID_PUBLIC_KEY.
const VAPID_KEY = 'BAEC_v8'
const VAPID_KEY_BYTES = new Uint8Array([0x04, 0x01, 0x02, 0xfe, 0xff])

function makePushSubscription(
  endpoint = 'https://push.example.com',
  applicationServerKey: ArrayBuffer | null = VAPID_KEY_BYTES.slice().buffer,
) {
  return {
    endpoint,
    options: { userVisibleOnly: true, applicationServerKey },
    toJSON: () => ({
      endpoint,
      keys: { p256dh: 'key123', auth: 'auth456' },
    }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  } as unknown as PushSubscription
}

function setupPushManager(opts: {
  supported?: boolean
  permission?: NotificationPermission
  subscription?: PushSubscription | null
  /** A worker that never becomes ready (none registered, e.g. outside production). */
  neverReady?: boolean
}) {
  const { supported = true, permission = 'granted', subscription = null, neverReady } = opts

  if (!supported) {
    Object.defineProperty(window, 'PushManager', { value: undefined, configurable: true })
    Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
    return
  }

  Object.defineProperty(window, 'Notification', {
    value: { permission, requestPermission: vi.fn().mockResolvedValue(permission) },
    configurable: true,
    writable: true,
  })

  const mockSubscribe = vi.fn().mockResolvedValue(makePushSubscription())
  const mockGetSubscription = vi.fn().mockResolvedValue(subscription)

  const registration = {
    pushManager: { subscribe: mockSubscribe, getSubscription: mockGetSubscription },
  }
  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      ready: neverReady ? new Promise(() => {}) : Promise.resolve(registration),
      getRegistration: async () => (neverReady ? undefined : registration),
    },
    configurable: true,
  })

  Object.defineProperty(window, 'PushManager', { value: class PushManager {}, configurable: true })

  return { mockSubscribe, mockGetSubscription }
}

// A subscription the browser still holds from before the VAPID key was rotated.
const OLD_ENDPOINT = 'https://push.example.com/old'
const OLD_KEY_BYTES = new Uint8Array([0x04, 0x09, 0x08, 0x07, 0x06])

/** One page load's device state, as RemindersRow and PwaBootstrap read it. */
async function readState(): Promise<string | undefined> {
  const { result } = renderHook(() => usePushSubscription())
  let state: string | undefined
  await act(async () => {
    state = await result.current.deviceState(VAPID_KEY)
  })
  return state
}

/**
 * A granted browser that keeps what it is given, starting from `initial`, so
 * two loads can be compared. `fresh` is what pushManager.subscribe hands out,
 * unless a subscription is held already: then, as in a browser, it is that one.
 */
function statefulBrowser(initial: PushSubscription | null): {
  readonly fresh: PushSubscription
  readonly held: () => PushSubscription | null
} {
  let held = initial
  const fresh = makePushSubscription('https://push.example.com/new')
  for (const subscription of [initial, fresh]) {
    if (!subscription) continue
    vi.mocked(subscription.unsubscribe).mockImplementation(async () => {
      held = null
      return true
    })
  }
  const mocks = setupPushManager({ permission: 'granted' })!
  mocks.mockGetSubscription.mockImplementation(async () => held)
  mocks.mockSubscribe.mockImplementation(async () => {
    held ??= fresh
    return held
  })
  return { fresh, held: () => held }
}

/** The two ways a save does not go through: refused with `{ error }`, or rejected. */
const SAVE_FAILURES = [
  ['refuses it', () => mockSubscribeToPush.mockResolvedValueOnce({ error: 'Too many requests' })],
  ['rejects', () => mockSubscribeToPush.mockRejectedValueOnce(new Error('Network error'))],
] as const

describe('usePushSubscription', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    mockPushDeviceStatus.mockReset().mockResolvedValue(SAVED)
  })

  it('returns isSupported=false when PushManager unavailable', () => {
    setupPushManager({ supported: false })
    const { result } = renderHook(() => usePushSubscription())
    expect(result.current.isSupported).toBe(false)
  })

  it('returns isSupported=true when PushManager available', () => {
    setupPushManager({})
    const { result } = renderHook(() => usePushSubscription())
    expect(result.current.isSupported).toBe(true)
  })

  it('subscribe requests permission, passes the VAPID key as bytes, and saves it', async () => {
    const mocks = setupPushManager({ permission: 'granted' })!
    const { result } = renderHook(() => usePushSubscription())

    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.subscribe(VAPID_KEY)
    })

    expect(outcome).toBe('subscribed')
    expect(mocks.mockSubscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: VAPID_KEY_BYTES,
    })
    expect(mockSubscribeToPush).toHaveBeenCalledWith({
      endpoint: 'https://push.example.com',
      p256dh: 'key123',
      auth: 'auth456',
    })
  })

  it('decodes the base64url alphabet and missing padding', async () => {
    const mocks = setupPushManager({ permission: 'granted' })!
    const { result } = renderHook(() => usePushSubscription())

    await act(async () => {
      // '-_8' is base64url for 0xfb 0xff (base64 '+/8='), unpadded.
      await result.current.subscribe('-_8')
    })

    const [{ applicationServerKey }] = mocks.mockSubscribe.mock.calls[0]!
    expect(applicationServerKey).toEqual(new Uint8Array([0xfb, 0xff]))
  })

  it('reports failed when the browser refuses to subscribe', async () => {
    const mocks = setupPushManager({ permission: 'granted' })!
    mocks.mockSubscribe.mockRejectedValueOnce(new Error('AbortError'))
    const { result } = renderHook(() => usePushSubscription())

    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.subscribe(VAPID_KEY)
    })

    expect(outcome).toBe('failed')
    expect(mockSubscribeToPush).not.toHaveBeenCalled()
  })

  it('reports failed and drops the unsaved browser subscription when the server refuses it', async () => {
    const mocks = setupPushManager({ permission: 'granted' })!
    const fresh = makePushSubscription()
    mocks.mockSubscribe.mockResolvedValueOnce(fresh)
    mockSubscribeToPush.mockResolvedValueOnce({ error: 'Unauthorized' })
    const { result } = renderHook(() => usePushSubscription())

    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.subscribe(VAPID_KEY)
    })

    expect(outcome).toBe('failed')
    expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('reports failed, not a rejection, when the configured key is malformed', async () => {
    const mocks = setupPushManager({ permission: 'granted' })!
    const { result } = renderHook(() => usePushSubscription())

    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.subscribe('not*base64')
    })

    expect(outcome).toBe('failed')
    expect(mocks.mockSubscribe).not.toHaveBeenCalled()
  })

  it('returns isSupported=false when the Notification API is missing', () => {
    setupPushManager({})
    Object.defineProperty(window, 'Notification', {
      value: undefined,
      configurable: true,
      writable: true,
    })
    const { result } = renderHook(() => usePushSubscription())
    expect(result.current.isSupported).toBe(false)
  })

  it('subscribe reports denied and saves nothing when permission is denied', async () => {
    setupPushManager({ permission: 'denied' })
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'default', requestPermission: vi.fn().mockResolvedValue('denied') },
      configurable: true,
      writable: true,
    })
    const { result } = renderHook(() => usePushSubscription())

    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.subscribe(VAPID_KEY)
    })

    expect(outcome).toBe('denied')
    expect(mockSubscribeToPush).not.toHaveBeenCalled()
  })

  it('unsubscribe calls unsubscribeFromPush with endpoint', async () => {
    const sub = makePushSubscription('https://push.example.com/sub')
    setupPushManager({ subscription: sub })
    const { result } = renderHook(() => usePushSubscription())

    await act(async () => {
      await result.current.unsubscribe()
    })

    expect(mockUnsubscribeFromPush).toHaveBeenCalledWith('https://push.example.com/sub')
  })

  it('unsubscribe rejects when the server refuses the removal, so the caller reports it', async () => {
    setupPushManager({ subscription: makePushSubscription('https://push.example.com/sub') })
    mockUnsubscribeFromPush.mockResolvedValueOnce({ error: 'Too many requests' })
    const { result } = renderHook(() => usePushSubscription())

    await act(async () => {
      await expect(result.current.unsubscribe()).rejects.toThrow('Could not remove this device')
    })
  })

  it('unsubscribe removes the server row when the browser refuses its half, and still rejects', async () => {
    const sub = makePushSubscription('https://push.example.com/sub')
    vi.spyOn(sub, 'unsubscribe').mockRejectedValueOnce(new Error('Push service unreachable'))
    setupPushManager({ subscription: sub })
    const { result } = renderHook(() => usePushSubscription())

    await act(async () => {
      await expect(result.current.unsubscribe()).rejects.toThrow('Push service unreachable')
    })

    expect(mockUnsubscribeFromPush).toHaveBeenCalledWith('https://push.example.com/sub')
  })

  it('unsubscribe is no-op when no active subscription', async () => {
    setupPushManager({ subscription: null })
    const { result } = renderHook(() => usePushSubscription())

    await act(async () => {
      await result.current.unsubscribe()
    })

    expect(mockUnsubscribeFromPush).not.toHaveBeenCalled()
  })

  it('subscribe reports unsupported and does nothing when not supported', async () => {
    setupPushManager({ supported: false })
    const { result } = renderHook(() => usePushSubscription())

    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.subscribe(VAPID_KEY)
    })

    expect(outcome).toBe('unsupported')
    expect(mockSubscribeToPush).not.toHaveBeenCalled()
  })

  it('unsubscribe is no-op when not supported', async () => {
    setupPushManager({ supported: false })
    const { result } = renderHook(() => usePushSubscription())

    await act(async () => {
      await result.current.unsubscribe()
    })

    expect(mockUnsubscribeFromPush).not.toHaveBeenCalled()
  })

  it.each([
    ['unsupported', { supported: false }],
    ['denied', { permission: 'denied' as const, subscription: makePushSubscription() }],
    ['inactive', { permission: 'granted' as const, subscription: null }],
    ['inactive', { permission: 'default' as const, subscription: makePushSubscription() }],
    ['active', { permission: 'granted' as const, subscription: makePushSubscription() }],
  ])('deviceState reports %s for this device', async (expected, setup) => {
    setupPushManager(setup)
    const { result } = renderHook(() => usePushSubscription())

    let state: string | undefined
    await act(async () => {
      state = await result.current.deviceState(VAPID_KEY)
    })

    expect(state).toBe(expected)
  })

  describe('deviceState when the VAPID key was rotated', () => {
    it('re-subscribes under the current key, saves it, and removes the old row', async () => {
      const old = makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer)
      const mocks = setupPushManager({ permission: 'granted', subscription: old })!

      expect(await readState()).toBe('active')
      expect(old.unsubscribe).toHaveBeenCalledTimes(1)
      expect(mocks.mockSubscribe).toHaveBeenCalledWith({
        userVisibleOnly: true,
        applicationServerKey: VAPID_KEY_BYTES,
      })
      expect(mockSubscribeToPush).toHaveBeenCalledWith({
        endpoint: 'https://push.example.com',
        p256dh: 'key123',
        auth: 'auth456',
      })
      expect(mockUnsubscribeFromPush).toHaveBeenCalledWith(OLD_ENDPOINT)
      expect(mockPushDeviceStatus).not.toHaveBeenCalled()
    })

    it('removes the old row before saving the new one, so a reused endpoint survives', async () => {
      // Same endpoint, new key: deleting after the save would drop the new row.
      const old = makePushSubscription('https://push.example.com', OLD_KEY_BYTES.buffer)
      setupPushManager({ permission: 'granted', subscription: old })

      expect(await readState()).toBe('active')
      const [removedAt] = mockUnsubscribeFromPush.mock.invocationCallOrder
      const [savedAt] = mockSubscribeToPush.mock.invocationCallOrder
      expect(removedAt).toBeLessThan(savedAt!)
    })

    it.each([
      ['a shorter key sharing its first bytes', VAPID_KEY_BYTES.slice(0, 4).buffer],
      ['a longer key starting with the same bytes', new Uint8Array([...VAPID_KEY_BYTES, 1]).buffer],
      ['no key at all', null],
    ])('treats %s as a different key', async (_label, key) => {
      const old = makePushSubscription(OLD_ENDPOINT, key)
      const mocks = setupPushManager({ permission: 'granted', subscription: old })!

      expect(await readState()).toBe('active')
      expect(old.unsubscribe).toHaveBeenCalledTimes(1)
      expect(mocks.mockSubscribe).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['inactive', 'default' as const],
      ['denied', 'denied' as const],
    ])(
      'reports %s and does not re-subscribe once permission is %s',
      async (expected, permission) => {
        const old = makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer)
        const mocks = setupPushManager({ permission, subscription: old })!

        expect(await readState()).toBe(expected)
        expect(old.unsubscribe).not.toHaveBeenCalled()
        expect(mocks.mockSubscribe).not.toHaveBeenCalled()
        expect(mockSubscribeToPush).not.toHaveBeenCalled()
      },
    )

    it('reports inactive when the browser refuses the new subscription', async () => {
      const old = makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer)
      const mocks = setupPushManager({ permission: 'granted', subscription: old })!
      mocks.mockSubscribe.mockRejectedValueOnce(new Error('NotAllowedError'))

      expect(await readState()).toBe('inactive')
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
    })

    it('drops the browser subscription before subscribing under the new key', async () => {
      const old = makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer)
      const mocks = setupPushManager({ permission: 'granted', subscription: old })!

      await readState()
      const [unsubscribedAt] = vi.mocked(old.unsubscribe).mock.invocationCallOrder
      const [subscribedAt] = mocks.mockSubscribe.mock.invocationCallOrder
      expect(unsubscribedAt).toBeLessThan(subscribedAt!)
    })

    it('reports inactive when the server does not save the new subscription', async () => {
      setupPushManager({
        permission: 'granted',
        subscription: makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer),
      })
      mockSubscribeToPush.mockResolvedValueOnce({ error: 'Too many requests' })

      expect(await readState()).toBe('inactive')
    })

    it.each(SAVE_FAILURES)(
      'drops the new subscription when the server %s, so the next load is not active',
      async (_label, failSave) => {
        const { fresh } = statefulBrowser(makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer))
        failSave()

        expect(await readState()).toBe('inactive')
        expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
        expect(await readState()).toBe('inactive')
      },
    )

    it.each(SAVE_FAILURES)(
      'retries a failed drop once when the server %s, so the next load is not active',
      async (_label, failSave) => {
        const { fresh } = statefulBrowser(makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer))
        vi.mocked(fresh.unsubscribe).mockRejectedValueOnce(new Error('unsubscribe failed'))
        failSave()

        expect(await readState()).toBe('inactive')
        expect(fresh.unsubscribe).toHaveBeenCalledTimes(2)
        expect(await readState()).toBe('inactive')
      },
    )

    it('reports unsupported and drops the new subscription when its push service is refused', async () => {
      const { fresh } = statefulBrowser(makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer))
      mockSubscribeToPush.mockResolvedValueOnce({ error: UNSUPPORTED_PUSH_SERVICE })

      expect(await readState()).toBe('unsupported')
      expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
    })

    it('reports inactive with the reload notice when the renewal save is from an older build', async () => {
      const { fresh } = statefulBrowser(makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer))
      mockSubscribeToPush.mockRejectedValueOnce(
        new UnrecognizedActionError('Server Action not found'),
      )

      expect(await readState()).toBe('inactive')
      expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
      expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
    })

    it('stops after one retry when the drop keeps failing', async () => {
      const { fresh } = statefulBrowser(makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer))
      vi.mocked(fresh.unsubscribe).mockRejectedValue(new Error('unsubscribe failed'))
      mockSubscribeToPush.mockRejectedValueOnce(new Error('Network error'))

      expect(await readState()).toBe('inactive')
      expect(fresh.unsubscribe).toHaveBeenCalledTimes(2)
    })

    it('still subscribes and saves when the old row delete is refused', async () => {
      const old = makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer)
      const mocks = setupPushManager({ permission: 'granted', subscription: old })!
      mockUnsubscribeFromPush.mockResolvedValueOnce({ error: 'Too many requests' })

      expect(await readState()).toBe('active')
      expect(mockUnsubscribeFromPush).toHaveBeenCalledWith(OLD_ENDPOINT)
      expect(mocks.mockSubscribe).toHaveBeenCalledTimes(1)
      expect(mockSubscribeToPush).toHaveBeenCalledTimes(1)
    })

    it('still subscribes and saves when the old row delete rejects', async () => {
      const old = makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer)
      const mocks = setupPushManager({ permission: 'granted', subscription: old })!
      mockUnsubscribeFromPush.mockRejectedValueOnce(new Error('Network error'))

      expect(await readState()).toBe('active')
      expect(mocks.mockSubscribe).toHaveBeenCalledTimes(1)
      expect(mockSubscribeToPush).toHaveBeenCalledTimes(1)
    })

    it('shares one renewal between callers that start together', async () => {
      const old = makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer)
      const mocks = setupPushManager({ permission: 'granted', subscription: old })!
      const first = renderHook(() => usePushSubscription())
      const second = renderHook(() => usePushSubscription())
      let states: string[] = []
      await act(async () => {
        states = await Promise.all([
          first.result.current.deviceState(VAPID_KEY),
          second.result.current.deviceState(VAPID_KEY),
        ])
      })

      expect(states).toEqual(['active', 'active'])
      expect(old.unsubscribe).toHaveBeenCalledTimes(1)
      expect(mockUnsubscribeFromPush).toHaveBeenCalledTimes(1)
      expect(mocks.mockSubscribe).toHaveBeenCalledTimes(1)
      expect(mockSubscribeToPush).toHaveBeenCalledTimes(1)
    })

    it('runs a fresh renewal once the shared one has settled', async () => {
      const old = makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer)
      const mocks = setupPushManager({ permission: 'granted', subscription: old })!

      await readState()
      await readState()
      expect(mocks.mockSubscribe).toHaveBeenCalledTimes(2)
    })

    it('reports a state, not a rejection, when the configured key is malformed', async () => {
      const current = makePushSubscription()
      const mocks = setupPushManager({ permission: 'granted', subscription: current })!
      const { result } = renderHook(() => usePushSubscription())

      let state: string | undefined
      await act(async () => {
        state = await result.current.deviceState('not*base64')
      })

      expect(state).toBe('inactive')
      expect(current.unsubscribe).not.toHaveBeenCalled()
      expect(mocks.mockSubscribe).not.toHaveBeenCalled()
    })
  })

  describe('deviceState when the subscription is under the current key', () => {
    it('leaves a saved subscription untouched', async () => {
      const current = makePushSubscription()
      const mocks = setupPushManager({ permission: 'granted', subscription: current })!

      expect(await readState()).toBe('active')
      expect(mockPushDeviceStatus).toHaveBeenCalledWith('https://push.example.com')
      expect(current.unsubscribe).not.toHaveBeenCalled()
      expect(mocks.mockSubscribe).not.toHaveBeenCalled()
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
      expect(mockUnsubscribeFromPush).not.toHaveBeenCalled()
    })

    it('replaces one the server has not saved while reminders are on, and saves the new one', async () => {
      const current = makePushSubscription()
      const { fresh, held } = statefulBrowser(current)
      mockPushDeviceStatus.mockResolvedValue(NOT_SAVED)

      expect(await readState()).toBe('active')
      expect(current.unsubscribe).toHaveBeenCalledTimes(1)
      expect(held()).toBe(fresh)
      expect(mockSubscribeToPush).toHaveBeenCalledTimes(1)
      expect(mockSubscribeToPush).toHaveBeenCalledWith({
        endpoint: 'https://push.example.com/new',
        p256dh: 'key123',
        auth: 'auth456',
      })
    })

    it('drops one the server has not saved while reminders are off, and leaves it at that', async () => {
      const current = makePushSubscription()
      const { held } = statefulBrowser(current)
      mockPushDeviceStatus.mockResolvedValue(NOT_SAVED_REMINDERS_OFF)

      expect(await readState()).toBe('inactive')
      expect(held()).toBeNull()
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
      expect(await readState()).toBe('inactive')
      expect(mockPushDeviceStatus).toHaveBeenCalledTimes(1)
    })

    it.each(SAVE_FAILURES)(
      'reports inactive and drops the replacement when the server %s',
      async (_label, failSave) => {
        const { fresh, held } = statefulBrowser(makePushSubscription())
        mockPushDeviceStatus.mockResolvedValue(NOT_SAVED)
        failSave()

        expect(await readState()).toBe('inactive')
        expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
        expect(held()).toBeNull()
      },
    )

    it('reports unsupported when the replacement has a push service the server refuses', async () => {
      statefulBrowser(makePushSubscription())
      mockPushDeviceStatus.mockResolvedValue(NOT_SAVED)
      mockSubscribeToPush.mockResolvedValueOnce({ error: UNSUPPORTED_PUSH_SERVICE })

      expect(await readState()).toBe('unsupported')
    })

    it('reports inactive, saving nothing, when the browser refuses to drop it', async () => {
      const current = makePushSubscription()
      statefulBrowser(current)
      vi.mocked(current.unsubscribe).mockRejectedValue(new Error('Push service unreachable'))
      mockPushDeviceStatus.mockResolvedValue(NOT_SAVED)

      expect(await readState()).toBe('inactive')
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
    })

    describe('on a doubtful answer', () => {
      afterEach(() => {
        vi.useRealTimers()
      })

      async function expectUntouched(read: () => Promise<string | undefined>): Promise<void> {
        const current = makePushSubscription()
        const { held } = statefulBrowser(current)
        expect(await read()).toBe('active')
        expect(held()).toBe(current)
        expect(current.unsubscribe).not.toHaveBeenCalled()
        expect(mockSubscribeToPush).not.toHaveBeenCalled()
        expect(mockUnsubscribeFromPush).not.toHaveBeenCalled()
      }

      it.each([['Too many requests'], ['Unauthorized']])(
        'changes nothing when the server refuses the check (%s)',
        async (error) => {
          mockPushDeviceStatus.mockResolvedValue({ error })
          await expectUntouched(readState)
        },
      )

      it('changes nothing when the check rejects', async () => {
        mockPushDeviceStatus.mockRejectedValue(new Error('Network error'))
        await expectUntouched(readState)
        expect(toastError).not.toHaveBeenCalled()
      })

      it('changes nothing, and shows the reload notice, when the check is from an older build', async () => {
        mockPushDeviceStatus.mockRejectedValue(
          new UnrecognizedActionError('Server Action not found'),
        )
        await expectUntouched(readState)
        expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
      })

      it('changes nothing when the answer takes longer than five seconds, even if it then comes', async () => {
        vi.useFakeTimers()
        let answer: (status: typeof NOT_SAVED) => void = () => {}
        mockPushDeviceStatus.mockReturnValue(
          new Promise((resolve) => {
            answer = resolve
          }),
        )
        await expectUntouched(async () => {
          const { result } = renderHook(() => usePushSubscription())
          let state: string | undefined
          void result.current.deviceState(VAPID_KEY).then((value) => {
            state = value
          })
          expect(DEVICE_CHECK_TIMEOUT_MS).toBe(5_000)
          await vi.advanceTimersByTimeAsync(DEVICE_CHECK_TIMEOUT_MS - 1)
          expect(state).toBeUndefined()
          await vi.advanceTimersByTimeAsync(1)
          answer(NOT_SAVED)
          await vi.advanceTimersByTimeAsync(0)
          return state
        })
      })
    })

    it('stays inactive, asking and subscribing nothing, once signing out removed the subscription', async () => {
      const { held } = statefulBrowser(makePushSubscription())
      const { result } = renderHook(() => usePushSubscription())
      await act(() => result.current.unsubscribe())
      expect(held()).toBeNull()

      expect(await readState()).toBe('inactive')
      expect(held()).toBeNull()
      expect(mockPushDeviceStatus).not.toHaveBeenCalled()
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
    })
  })

  // Another tab is another page with the same browser subscription and the same
  // locks, which is what two hooks here share.
  describe('with two tabs at work', () => {
    let locks: ReturnType<typeof installWebLocks>
    beforeEach(() => {
      locks = installWebLocks()
    })
    afterEach(() => {
      removeWebLocks()
      vi.useRealTimers()
    })

    /** A server that knows what was saved, whose next `action` waits to be let through. */
    function serverHolding(action: 'save' | 'check'): { readonly letThrough: () => void } {
      const saved = new Set<string>()
      let letThrough = (): void => {}
      const held = new Promise<void>((resolve) => {
        letThrough = resolve
      })
      mockSubscribeToPush.mockImplementationOnce(async ({ endpoint }: { endpoint: string }) => {
        if (action === 'save') await held
        saved.add(endpoint)
        return { data: { endpoint } }
      })
      mockPushDeviceStatus.mockImplementation(async (endpoint: string) => {
        const status = saved.has(endpoint) ? SAVED : NOT_SAVED_REMINDERS_OFF
        if (action === 'check') await held
        return status
      })
      return { letThrough: () => letThrough() }
    }

    /** Lets every step that can run, run. */
    async function settle(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    it('a check waits for a tap that has subscribed but not saved yet', async () => {
      const { fresh, held } = statefulBrowser(null)
      const { letThrough } = serverHolding('save')
      const tab = renderHook(() => usePushSubscription()).result.current
      const other = renderHook(() => usePushSubscription()).result.current

      const tapped = tab.subscribe(VAPID_KEY)
      await settle()
      expect(held()).toBe(fresh)
      const state = other.deviceState(VAPID_KEY)
      await settle()
      letThrough()

      expect(await tapped).toBe('subscribed')
      expect(await state).toBe('active')
      expect(held()).toBe(fresh)
    })

    it('a tap waits for a check that is about to drop the subscription', async () => {
      const { fresh, held } = statefulBrowser(makePushSubscription())
      const { letThrough } = serverHolding('check')
      const tab = renderHook(() => usePushSubscription()).result.current
      const other = renderHook(() => usePushSubscription()).result.current

      const state = other.deviceState(VAPID_KEY)
      await settle()
      const tapped = tab.subscribe(VAPID_KEY)
      await settle()
      letThrough()

      expect(await state).toBe('inactive')
      expect(await tapped).toBe('subscribed')
      expect(held()).toBe(fresh)
      expect(mockSubscribeToPush).toHaveBeenCalledTimes(1)
      expect(mockSubscribeToPush.mock.calls[0]?.[0]).toMatchObject({ endpoint: fresh.endpoint })
    })

    it('a tap opens the permission prompt at once, whoever holds the lock', async () => {
      setupPushManager({ permission: 'granted' })
      const release = locks.holdElsewhere(PUSH_LOCK)
      const { result } = renderHook(() => usePushSubscription())

      const tapped = result.current.subscribe(VAPID_KEY)
      expect(Notification.requestPermission).toHaveBeenCalledTimes(1)
      await settle()
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
      release()
      expect(await tapped).toBe('subscribed')
    })

    it('unsubscribe waits for a save under way, and the device ends with neither half', async () => {
      const { fresh, held } = statefulBrowser(null)
      const { letThrough } = serverHolding('save')
      const tab = renderHook(() => usePushSubscription()).result.current

      const tapped = tab.subscribe(VAPID_KEY)
      await settle()
      const removed = tab.unsubscribe()
      await settle()
      expect(held()).toBe(fresh)
      expect(mockUnsubscribeFromPush).not.toHaveBeenCalled()
      letThrough()

      expect(await tapped).toBe('failed')
      await removed
      expect(held()).toBeNull()
      expect(mockUnsubscribeFromPush).toHaveBeenCalledWith(fresh.endpoint)
    })

    it('unsubscribe goes ahead after a second when the lock stays held', async () => {
      vi.useFakeTimers()
      const current = makePushSubscription()
      setupPushManager({ permission: 'granted', subscription: current })
      locks.holdElsewhere(PUSH_LOCK)
      const { result } = renderHook(() => usePushSubscription())
      const removed = result.current.unsubscribe()

      expect(UNSUBSCRIBE_LOCK_WAIT_MS).toBe(1_000)
      await vi.advanceTimersByTimeAsync(UNSUBSCRIBE_LOCK_WAIT_MS - 1)
      expect(current.unsubscribe).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await removed
      expect(current.unsubscribe).toHaveBeenCalledTimes(1)
      expect(mockUnsubscribeFromPush).toHaveBeenCalledTimes(1)
    })

    it('unsubscribe that fails under the lock rejects without a second go, and lets the lock go', async () => {
      vi.useFakeTimers()
      const current = makePushSubscription()
      setupPushManager({ permission: 'granted', subscription: current })
      mockUnsubscribeFromPush.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, UNSUBSCRIBE_LOCK_WAIT_MS + 1))
        return { error: 'Too many requests' }
      })
      const { result } = renderHook(() => usePushSubscription())

      const removed = expect(result.current.unsubscribe()).rejects.toThrow('Could not remove')
      await vi.advanceTimersByTimeAsync(UNSUBSCRIBE_LOCK_WAIT_MS + 1)
      await removed
      expect(current.unsubscribe).toHaveBeenCalledTimes(1)
      expect(await result.current.deviceState(VAPID_KEY)).toBe('inactive')
      expect(vi.getTimerCount()).toBe(0)
    })

    it('a tap reports failed, subscribing nothing, once it waited ten seconds for its turn', async () => {
      vi.useFakeTimers()
      const { held } = statefulBrowser(null)
      const release = locks.holdElsewhere(PUSH_LOCK)
      const { result } = renderHook(() => usePushSubscription())
      let outcome: string | undefined
      void result.current.subscribe(VAPID_KEY).then((value) => {
        outcome = value
      })

      expect(SUBSCRIBE_LOCK_WAIT_MS).toBe(10_000)
      await vi.advanceTimersByTimeAsync(SUBSCRIBE_LOCK_WAIT_MS - 1)
      expect(outcome).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(outcome).toBe('failed')
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(held()).toBeNull()
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
    })

    // Signing out ends the session about here, so whatever the holder saves
    // afterwards would remind a signed-out device.
    describe('and one takes the device off push while the other holds the lock', () => {
      beforeEach(() => {
        vi.useFakeTimers()
      })

      /** Makes the next call of `mock` wait; the returned function lets it answer. */
      function heldBack(mock: ReturnType<typeof vi.fn>, answer: () => unknown): () => void {
        let release = (): void => {}
        const released = new Promise<void>((resolve) => {
          release = resolve
        })
        mock.mockImplementationOnce(() => released.then(answer))
        return () => release()
      }

      /** Another tab: its own copy of the module, sharing only what the browser shares. */
      async function otherTab(): Promise<PushSubscriptionControls> {
        vi.resetModules()
        const other = await import('@/hooks/use-push-subscription')
        return renderHook(() => other.usePushSubscription()).result.current
      }

      const tabs: [string, () => Promise<PushSubscriptionControls>][] = [
        ['the same tab', async () => renderHook(() => usePushSubscription()).result.current],
        ['another tab', otherTab],
      ]

      it.each(tabs)(
        'a check answered after %s gave up waiting subscribes nothing',
        async (_which, open) => {
          const { held } = statefulBrowser(makePushSubscription())
          const answer = heldBack(mockPushDeviceStatus, () => NOT_SAVED)
          const signingOut = await open()
          const state = renderHook(() => usePushSubscription()).result.current.deviceState(
            VAPID_KEY,
          )
          await vi.advanceTimersByTimeAsync(0)
          const removed = signingOut.unsubscribe()
          await vi.advanceTimersByTimeAsync(UNSUBSCRIBE_LOCK_WAIT_MS)
          await removed
          answer()

          expect(await state).toBe('inactive')
          expect(held()).toBeNull()
          expect(mockSubscribeToPush).not.toHaveBeenCalled()
          expect(await readState()).toBe('inactive')
        },
      )

      it.each([
        ['saved', () => SAVED],
        ['refused', () => ({ error: 'Too many requests' })],
      ])('a check answered "%s" after the removal reads inactive', async (_answer, status) => {
        statefulBrowser(makePushSubscription())
        const answer = heldBack(mockPushDeviceStatus, status)
        const tab = renderHook(() => usePushSubscription()).result.current
        const state = tab.deviceState(VAPID_KEY)
        await vi.advanceTimersByTimeAsync(0)
        const removed = tab.unsubscribe()
        await vi.advanceTimersByTimeAsync(UNSUBSCRIBE_LOCK_WAIT_MS)
        await removed
        answer()

        expect(await state).toBe('inactive')
        expect(mockUnsubscribeFromPush).toHaveBeenCalledTimes(1)
      })

      it.each(tabs)(
        'a renewal between its drop and its subscribe goes no further, and %s does not wait for it',
        async (_which, open) => {
          const { held } = statefulBrowser(makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer))
          const { ready } = navigator.serviceWorker
          const { pushManager } = await ready
          const rowRemoved = heldBack(mockUnsubscribeFromPush, () => ({ data: { success: true } }))
          const signingOut = await open()
          const state = renderHook(() => usePushSubscription()).result.current.deviceState(
            VAPID_KEY,
          )
          await vi.advanceTimersByTimeAsync(0)
          expect(held()).toBeNull()

          await signingOut.unsubscribe()
          rowRemoved()

          expect(await state).toBe('inactive')
          expect(pushManager.subscribe).not.toHaveBeenCalled()
          expect(mockSubscribeToPush).not.toHaveBeenCalled()
        },
      )

      it.each<
        [string, PushSubscription | null, (tab: PushSubscriptionControls) => unknown, string]
      >([
        [
          'renewal',
          makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer),
          (tab) => tab.deviceState(VAPID_KEY),
          'inactive',
        ],
        ['tap', null, (tab) => tab.subscribe(VAPID_KEY), 'failed'],
      ])(
        'a %s the browser is still subscribing drops the subscription unsaved',
        async (_what, initial, start, outcome) => {
          const { fresh, held } = statefulBrowser(initial)
          const { pushManager } = await navigator.serviceWorker.ready
          const subscribe = vi.mocked(pushManager.subscribe)
          const browserSubscribe = subscribe.getMockImplementation()!
          const subscribed = heldBack(subscribe, () => browserSubscribe())
          const tab = renderHook(() => usePushSubscription()).result.current
          const started = start(tab)
          await vi.advanceTimersByTimeAsync(0)
          await tab.unsubscribe()
          subscribed()

          expect(await started).toBe(outcome)
          expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
          expect(held()).toBeNull()
          expect(mockSubscribeToPush).not.toHaveBeenCalled()
        },
      )

      it('a save that lands after the removal is taken back, browser first', async () => {
        const { fresh, held } = statefulBrowser(
          makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer),
        )
        const save = heldBack(mockSubscribeToPush, () => ({ data: {} }))
        const tab = renderHook(() => usePushSubscription()).result.current
        const state = tab.deviceState(VAPID_KEY)
        await vi.advanceTimersByTimeAsync(0)
        const removed = tab.unsubscribe()
        await vi.advanceTimersByTimeAsync(UNSUBSCRIBE_LOCK_WAIT_MS)
        await removed
        mockUnsubscribeFromPush.mockClear()
        save()

        expect(await state).toBe('inactive')
        expect(held()).toBeNull()
        expect(mockUnsubscribeFromPush).toHaveBeenCalledExactlyOnceWith(fresh.endpoint)
        expect(vi.mocked(fresh.unsubscribe).mock.invocationCallOrder.at(-1)).toBeLessThan(
          mockUnsubscribeFromPush.mock.invocationCallOrder[0]!,
        )
      })

      it('a tap whose permission prompt was still open subscribes nothing', async () => {
        const { held } = statefulBrowser(null)
        const granted = heldBack(vi.mocked(Notification.requestPermission), () => 'granted')
        const tab = renderHook(() => usePushSubscription()).result.current
        const tapped = tab.subscribe(VAPID_KEY)
        await tab.unsubscribe()
        granted()

        expect(await tapped).toBe('failed')
        expect(held()).toBeNull()
      })

      it('a tap still waiting for its turn subscribes nothing', async () => {
        const { held } = statefulBrowser(null)
        const release = locks.holdElsewhere(PUSH_LOCK)
        const tab = renderHook(() => usePushSubscription()).result.current
        const tapped = tab.subscribe(VAPID_KEY)
        await vi.advanceTimersByTimeAsync(0)
        await tab.unsubscribe()
        release()

        expect(await tapped).toBe('failed')
        expect(held()).toBeNull()
        expect(mockSubscribeToPush).not.toHaveBeenCalled()
      })
    })
  })

  describe('after the browser refused its half of the removal', () => {
    /** Signs out of a browser that keeps its subscription; the server's row is gone. */
    async function signOutRefused(): Promise<ReturnType<typeof statefulBrowser>> {
      const current = makePushSubscription()
      const browser = statefulBrowser(current)
      vi.mocked(current.unsubscribe).mockRejectedValueOnce(new Error('Push service unreachable'))
      const { result } = renderHook(() => usePushSubscription())
      await expect(result.current.unsubscribe()).rejects.toThrow('Push service unreachable')
      expect(browser.held()).toBe(current)
      mockPushDeviceStatus.mockResolvedValue(NOT_SAVED)
      mockUnsubscribeFromPush.mockClear()
      return browser
    }

    it('the next sign-in finishes the removal and does not subscribe by itself', async () => {
      const { held } = await signOutRefused()

      expect(await readState()).toBe('inactive')
      expect(held()).toBeNull()
      expect(mockUnsubscribeFromPush).toHaveBeenCalledExactlyOnceWith('https://push.example.com')
      expect(mockPushDeviceStatus).not.toHaveBeenCalled()
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
    })

    it('stays inactive, subscribing nothing, when the browser refuses again', async () => {
      const { held } = await signOutRefused()
      vi.mocked(held()!.unsubscribe).mockRejectedValue(new Error('Push service unreachable'))

      expect(await readState()).toBe('inactive')
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
    })

    it('does not renew it under a rotated key either', async () => {
      await signOutRefused()
      const { result } = renderHook(() => usePushSubscription())

      expect(await result.current.deviceState('-_8')).toBe('inactive')
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
    })

    it('a tap turns the device on again, renewals included', async () => {
      const { held } = await signOutRefused()
      const { result } = renderHook(() => usePushSubscription())
      expect(await result.current.subscribe(VAPID_KEY)).toBe('subscribed')
      mockSubscribeToPush.mockClear()

      expect(await readState()).toBe('active')
      expect(held()).not.toBeNull()
      expect(mockSubscribeToPush).toHaveBeenCalledTimes(1)
    })
  })

  describe('when the session ended under it', () => {
    const signedOut = new Error(SIGNED_OUT_ACTION_MESSAGE)

    it.each<[string, () => void]>([
      ['check', () => mockPushDeviceStatus.mockRejectedValueOnce(signedOut)],
      [
        'save',
        () => {
          mockPushDeviceStatus.mockResolvedValueOnce(NOT_SAVED)
          mockSubscribeToPush.mockRejectedValueOnce(signedOut)
        },
      ],
    ])('a %s in the background shows no notice', async (_what, fail) => {
      statefulBrowser(makePushSubscription())
      fail()
      await readState()
      expect(toastError).not.toHaveBeenCalled()
    })

    it('a renewal whose old row cannot be removed shows no notice', async () => {
      statefulBrowser(makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer))
      mockUnsubscribeFromPush.mockRejectedValueOnce(signedOut)
      await readState()
      expect(toastError).not.toHaveBeenCalled()
    })

    it('a save taken back shows no notice', async () => {
      statefulBrowser(makePushSubscription(OLD_ENDPOINT, OLD_KEY_BYTES.buffer))
      const { result } = renderHook(() => usePushSubscription())
      mockSubscribeToPush.mockImplementationOnce(async () => {
        await result.current.unsubscribe()
        mockUnsubscribeFromPush.mockRejectedValueOnce(signedOut)
        return { data: {} }
      })
      expect(await readState()).toBe('inactive')
      expect(mockUnsubscribeFromPush).toHaveBeenCalledTimes(3)
      expect(toastError).not.toHaveBeenCalled()
    })

    it('a tap still says so', async () => {
      statefulBrowser(null)
      mockSubscribeToPush.mockRejectedValueOnce(signedOut)
      const { result } = renderHook(() => usePushSubscription())
      expect(await result.current.subscribe(VAPID_KEY)).toBe('noticed')
      expect(toastError.mock.calls[0]?.[0]).toBe(SIGNED_OUT_NOTICE)
    })
  })

  it('works in a browser that blocks storage', async () => {
    const { held } = statefulBrowser(null)
    const blocked = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Denied', 'SecurityError')
    })
    const { result } = renderHook(() => usePushSubscription())

    expect(await result.current.subscribe(VAPID_KEY)).toBe('subscribed')
    expect(await readState()).toBe('active')
    await result.current.unsubscribe()
    expect(held()).toBeNull()
    blocked.mockRestore()
  })

  it('subscribe uses empty string fallback when subscription keys absent', async () => {
    setupPushManager({ permission: 'granted' })
    const subWithNoKeys = {
      endpoint: 'https://push.example.com',
      toJSON: () => ({ endpoint: 'https://push.example.com' }),
      unsubscribe: vi.fn().mockResolvedValue(true),
    } as unknown as PushSubscription
    const mocks = setupPushManager({})!
    mocks.mockSubscribe.mockResolvedValue(subWithNoKeys)

    const { result } = renderHook(() => usePushSubscription())
    await act(async () => {
      await result.current.subscribe(VAPID_KEY)
    })

    expect(mockSubscribeToPush).toHaveBeenCalledWith({
      endpoint: 'https://push.example.com',
      p256dh: '',
      auth: '',
    })
  })

  describe('subscribe when the save does not go through', () => {
    async function tap(): Promise<string | undefined> {
      const { result } = renderHook(() => usePushSubscription())
      let outcome: string | undefined
      await act(async () => {
        outcome = await result.current.subscribe(VAPID_KEY)
      })
      return outcome
    }

    it.each(SAVE_FAILURES)(
      'reports failed and drops the new subscription when the server %s',
      async (_label, failSave) => {
        const { fresh } = statefulBrowser(null)
        failSave()

        expect(await tap()).toBe('failed')
        expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
        expect(await readState()).toBe('inactive')
      },
    )

    it('reports unsupported and drops the new subscription when its push service is refused', async () => {
      const { fresh } = statefulBrowser(null)
      mockSubscribeToPush.mockResolvedValueOnce({ error: UNSUPPORTED_PUSH_SERVICE })

      expect(await tap()).toBe('unsupported')
      expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
      expect(await readState()).toBe('inactive')
    })

    it('reports noticed, shows the reload notice and drops the subscription when the save is from an older build', async () => {
      const { fresh } = statefulBrowser(null)
      mockSubscribeToPush.mockRejectedValueOnce(
        new UnrecognizedActionError('Server Action not found'),
      )

      expect(await tap()).toBe('noticed')
      expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
      expect(fresh.unsubscribe).toHaveBeenCalledTimes(1)
      expect(await readState()).toBe('inactive')
    })

    it('reports noticed when an older build fails anywhere in the tap', async () => {
      const mocks = setupPushManager({ permission: 'granted' })!
      mocks.mockSubscribe.mockRejectedValueOnce(
        new UnrecognizedActionError('Server Action not found'),
      )

      expect(await tap()).toBe('noticed')
      expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    })

    it('still reports failed when dropping the new subscription also fails', async () => {
      const { fresh } = statefulBrowser(null)
      vi.mocked(fresh.unsubscribe).mockRejectedValueOnce(new Error('unsubscribe failed'))
      mockSubscribeToPush.mockRejectedValueOnce(new Error('Network error'))

      expect(await tap()).toBe('failed')
    })
  })

  describe('when the service worker never becomes ready', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('waits five seconds', () => {
      expect(SERVICE_WORKER_READY_TIMEOUT_MS).toBe(5_000)
    })

    it('deviceState reports unavailable once the wait runs out, not before', async () => {
      setupPushManager({ permission: 'granted', neverReady: true })
      const { result } = renderHook(() => usePushSubscription())
      let state: string | undefined
      void result.current.deviceState(VAPID_KEY).then((value) => {
        state = value
      })

      await vi.advanceTimersByTimeAsync(SERVICE_WORKER_READY_TIMEOUT_MS - 1)
      expect(state).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(state).toBe('unavailable')
    })

    it('subscribe reports unavailable and saves nothing', async () => {
      setupPushManager({ permission: 'granted', neverReady: true })
      const { result } = renderHook(() => usePushSubscription())
      let outcome: string | undefined
      void result.current.subscribe(VAPID_KEY).then((value) => {
        outcome = value
      })

      await vi.advanceTimersByTimeAsync(SERVICE_WORKER_READY_TIMEOUT_MS)
      expect(outcome).toBe('unavailable')
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
    })

    it('unsubscribe settles at once with nothing to remove', async () => {
      setupPushManager({ permission: 'granted', neverReady: true })
      const { result } = renderHook(() => usePushSubscription())

      await result.current.unsubscribe()
      expect(mockUnsubscribeFromPush).not.toHaveBeenCalled()
    })
  })

  it('clears the wait once the service worker is ready', async () => {
    vi.useFakeTimers()
    setupPushManager({ permission: 'granted', subscription: makePushSubscription() })
    const { result } = renderHook(() => usePushSubscription())

    expect(await result.current.deviceState(VAPID_KEY)).toBe('active')
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  })
})

// For an account that is gone: its row went with it, so only the browser's half is left.
describe('dropDeviceSubscription', () => {
  /** A worker that `getRegistration` answers with at once. */
  function register(getSubscription: () => Promise<PushSubscription | null>): void {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { getRegistration: () => Promise.resolve({ pushManager: { getSubscription } }) },
      configurable: true,
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('ends the browser subscription and asks nothing of the server', async () => {
    const subscription = makePushSubscription()
    register(() => Promise.resolve(subscription))
    await dropDeviceSubscription()
    expect(subscription.unsubscribe).toHaveBeenCalledOnce()
    expect(mockUnsubscribeFromPush).not.toHaveBeenCalled()
  })

  it('has nothing to do without a subscription, a worker or support for either', async () => {
    register(() => Promise.resolve(null))
    await expect(dropDeviceSubscription()).resolves.toBeUndefined()
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { getRegistration: () => Promise.resolve(undefined) },
      configurable: true,
    })
    await expect(dropDeviceSubscription()).resolves.toBeUndefined()
    Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
    await expect(dropDeviceSubscription()).resolves.toBeUndefined()
  })

  it('never throws when the browser refuses', async () => {
    register(() => Promise.reject(new Error('refused')))
    await expect(dropDeviceSubscription()).resolves.toBeUndefined()
  })
})
