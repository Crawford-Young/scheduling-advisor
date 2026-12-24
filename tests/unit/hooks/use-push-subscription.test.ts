import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UNSUPPORTED_PUSH_SERVICE } from '@/lib/push-endpoint'
import {
  dropDeviceSubscription,
  SERVICE_WORKER_READY_TIMEOUT_MS,
  usePushSubscription,
} from '@/hooks/use-push-subscription'

const { mockSubscribeToPush, mockUnsubscribeFromPush } = vi.hoisted(() => ({
  mockSubscribeToPush: vi
    .fn()
    .mockResolvedValue({ data: { endpoint: 'https://push.example.com' } }),
  mockUnsubscribeFromPush: vi.fn().mockResolvedValue({ data: { success: true } }),
}))

const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastError },
}))

vi.mock('@/server/actions/push-subscriptions', () => ({
  subscribeToPush: mockSubscribeToPush,
  unsubscribeFromPush: mockUnsubscribeFromPush,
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

  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      ready: neverReady
        ? new Promise(() => {})
        : Promise.resolve({
            pushManager: { subscribe: mockSubscribe, getSubscription: mockGetSubscription },
          }),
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
 * two loads can be compared. `fresh` is what pushManager.subscribe hands out.
 */
function statefulBrowser(initial: PushSubscription | null): { readonly fresh: PushSubscription } {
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
    held = fresh
    return fresh
  })
  return { fresh }
}

/** The two ways a save does not go through: refused with `{ error }`, or rejected. */
const SAVE_FAILURES = [
  ['refuses it', () => mockSubscribeToPush.mockResolvedValueOnce({ error: 'Too many requests' })],
  ['rejects', () => mockSubscribeToPush.mockRejectedValueOnce(new Error('Network error'))],
] as const

describe('usePushSubscription', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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

    it('leaves a subscription under the current key untouched', async () => {
      const current = makePushSubscription()
      const mocks = setupPushManager({ permission: 'granted', subscription: current })!

      expect(await readState()).toBe('active')
      expect(current.unsubscribe).not.toHaveBeenCalled()
      expect(mocks.mockSubscribe).not.toHaveBeenCalled()
      expect(mockSubscribeToPush).not.toHaveBeenCalled()
      expect(mockUnsubscribeFromPush).not.toHaveBeenCalled()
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

    it('unsubscribe settles with nothing to remove', async () => {
      setupPushManager({ permission: 'granted', neverReady: true })
      const { result } = renderHook(() => usePushSubscription())
      let settled = false
      void result.current.unsubscribe().then(() => {
        settled = true
      })

      await vi.advanceTimersByTimeAsync(SERVICE_WORKER_READY_TIMEOUT_MS)
      expect(settled).toBe(true)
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
