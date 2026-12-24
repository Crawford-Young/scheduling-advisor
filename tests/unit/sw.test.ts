import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGIN = 'https://cybond.test'
const SW_SOURCE = readFileSync(path.resolve(__dirname, '../../public/sw.js'), 'utf8')

type Listener = (event: FakeEvent) => void

interface FakeEvent {
  readonly data?: { json(): unknown } | null
  readonly notification?: { readonly data: unknown; close(): void }
  waitUntil(promise: Promise<unknown>): void
}

interface FakeWindowClient {
  readonly url: string
  focus: ReturnType<typeof vi.fn>
  navigate: ReturnType<typeof vi.fn>
}

/** A worker global scope just big enough for `public/sw.js`, which it is run against. */
function loadWorker(windows: FakeWindowClient[] = []) {
  const listeners = new Map<string, Listener>()
  const scope = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    registration: { showNotification: vi.fn(async () => undefined) },
    clients: {
      matchAll: vi.fn(async () => windows),
      openWindow: vi.fn(async () => null),
    },
  }
  new Function('self', SW_SOURCE)(scope)

  async function dispatch(type: string, event: Omit<FakeEvent, 'waitUntil'>): Promise<void> {
    const pending: Promise<unknown>[] = []
    const listener = listeners.get(type)
    if (!listener) throw new Error(`sw.js has no ${type} listener`)
    listener({ ...event, waitUntil: (p) => pending.push(p) })
    await Promise.all(pending)
  }

  return { scope, listeners, dispatch }
}

function pushData(payload: unknown) {
  return {
    json: () => {
      if (typeof payload === 'string') return JSON.parse(payload)
      return payload
    },
  }
}

function windowClient(url: string): FakeWindowClient {
  const client: FakeWindowClient = {
    url,
    focus: vi.fn(async () => client),
    navigate: vi.fn(async () => client),
  }
  return client
}

describe('public/sw.js', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('listens for push and notificationclick only: no fetch handler, so nothing is cached', () => {
    const { listeners } = loadWorker()
    expect([...listeners.keys()].sort()).toEqual(['notificationclick', 'push'])
  })

  describe('push', () => {
    it('shows the payload title and body, with the url kept for the click', async () => {
      const { scope, dispatch } = loadWorker()
      await dispatch('push', {
        data: pushData({ title: 'Stretch in 10', body: 'Morning mobility', url: '/sessions/abc' }),
      })
      expect(scope.registration.showNotification).toHaveBeenCalledWith(
        'Stretch in 10',
        expect.objectContaining({
          body: 'Morning mobility',
          icon: '/icons/icon-192.png',
          data: { url: `${ORIGIN}/sessions/abc` },
        }),
      )
    })

    it('still shows a Cybond notification when the push carries no data', async () => {
      const { scope, dispatch } = loadWorker()
      await dispatch('push', { data: null })
      expect(scope.registration.showNotification).toHaveBeenCalledWith(
        'Cybond',
        expect.objectContaining({ body: '', data: { url: `${ORIGIN}/calendar` } }),
      )
    })

    it('still shows a Cybond notification when the payload is not JSON', async () => {
      const { scope, dispatch } = loadWorker()
      await dispatch('push', { data: pushData('not json') })
      expect(scope.registration.showNotification).toHaveBeenCalledWith(
        'Cybond',
        expect.objectContaining({ data: { url: `${ORIGIN}/calendar` } }),
      )
    })

    it('ignores fields of the wrong type', async () => {
      const { scope, dispatch } = loadWorker()
      await dispatch('push', { data: pushData({ title: 7, body: ['x'], url: 42 }) })
      expect(scope.registration.showNotification).toHaveBeenCalledWith(
        'Cybond',
        expect.objectContaining({ body: '', data: { url: `${ORIGIN}/calendar` } }),
      )
    })

    it('replaces the older notification of the same tag, and alerts again', async () => {
      const { scope, dispatch } = loadWorker()
      await dispatch('push', { data: pushData({ title: 'Strength', tag: 'event-1' }) })
      expect(scope.registration.showNotification).toHaveBeenCalledWith(
        'Strength',
        expect.objectContaining({ tag: 'event-1', renotify: true }),
      )
    })

    // A browser throws on renotify without a tag, and then nothing would show.
    it.each([
      ['no tag', undefined],
      ['an empty tag', ''],
      ['a tag of the wrong type', 7],
    ])('sets neither tag nor renotify for %s', async (_label, tag) => {
      const { scope, dispatch } = loadWorker()
      await dispatch('push', { data: pushData({ title: 'Hi', tag }) })
      const options: unknown = vi.mocked(scope.registration.showNotification).mock.lastCall?.at(1)
      expect(options).not.toHaveProperty('tag')
      expect(options).not.toHaveProperty('renotify')
    })

    it('never sends a click off-site: a foreign url falls back to the calendar', async () => {
      const { scope, dispatch } = loadWorker()
      await dispatch('push', {
        data: pushData({ title: 'Hi', body: '', url: 'https://evil.test/phish' }),
      })
      expect(scope.registration.showNotification).toHaveBeenCalledWith(
        'Hi',
        expect.objectContaining({ data: { url: `${ORIGIN}/calendar` } }),
      )
    })
  })

  it('still shows the notification when the url cannot be parsed', async () => {
    const { scope, dispatch } = loadWorker()
    await dispatch('push', { data: pushData({ title: 'Hi', body: '', url: 'http://' }) })
    expect(scope.registration.showNotification).toHaveBeenCalledWith(
      'Hi',
      expect.objectContaining({ data: { url: `${ORIGIN}/calendar` } }),
    )
  })

  describe('notificationclick', () => {
    function click(url: unknown) {
      return { notification: { data: { url }, close: vi.fn() } }
    }

    it('closes the notification', async () => {
      const { dispatch } = loadWorker()
      const event = click(`${ORIGIN}/calendar`)
      await dispatch('notificationclick', event)
      expect(event.notification.close).toHaveBeenCalled()
    })

    it('focuses a window already on the url', async () => {
      const there = windowClient(`${ORIGIN}/sessions/abc`)
      const { scope, dispatch } = loadWorker([windowClient(`${ORIGIN}/calendar`), there])
      await dispatch('notificationclick', click(`${ORIGIN}/sessions/abc`))
      expect(there.focus).toHaveBeenCalled()
      expect(there.navigate).not.toHaveBeenCalled()
      expect(scope.clients.openWindow).not.toHaveBeenCalled()
    })

    it('focuses an open Cybond window and takes it to the url', async () => {
      const open = windowClient(`${ORIGIN}/calendar`)
      const { scope, dispatch } = loadWorker([open])
      await dispatch('notificationclick', click(`${ORIGIN}/sessions/abc`))
      expect(open.focus).toHaveBeenCalled()
      expect(open.navigate).toHaveBeenCalledWith(`${ORIGIN}/sessions/abc`)
      expect(scope.clients.openWindow).not.toHaveBeenCalled()
    })

    it('opens the url when no Cybond window is open', async () => {
      const { scope, dispatch } = loadWorker([])
      await dispatch('notificationclick', click(`${ORIGIN}/sessions/abc`))
      expect(scope.clients.matchAll).toHaveBeenCalledWith({ type: 'window' })
      expect(scope.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/sessions/abc`)
    })

    it('opens the calendar when the notification carries no usable url', async () => {
      const { scope, dispatch } = loadWorker([])
      await dispatch('notificationclick', { notification: { data: null, close: vi.fn() } })
      expect(scope.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/calendar`)
    })
  })
})
