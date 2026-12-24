import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSendNotification = vi.hoisted(() => vi.fn().mockResolvedValue({}))
const mockSetVapidDetails = vi.hoisted(() => vi.fn())
const mockWhereDelete = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhereDelete }))
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
const pushSubscriptions = vi.hoisted(() => ({
  endpoint: 'col:endpoint',
  p256dh: 'col:p256dh',
  auth: 'col:auth',
}))

// web-push 4 is ESM-only with named exports and no default export.
vi.mock('web-push', () => ({
  setVapidDetails: mockSetVapidDetails,
  sendNotification: mockSendNotification,
}))

vi.mock('@/env', () => ({
  env: {
    VAPID_EMAIL: 'test@example.com',
    NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'public-key',
    VAPID_PRIVATE_KEY: 'private-key',
  },
}))

vi.mock('@/db', () => ({ db: { delete: mockDelete } }))
vi.mock('@/db/schema', () => ({ pushSubscriptions }))
vi.mock('drizzle-orm', () => ({
  eq: (column: unknown, value: unknown) => ({ eq: [column, value] }),
  and: (...conditions: unknown[]) => ({ and: conditions }),
}))
vi.mock('@/lib/logger', () => ({ logger }))

import { webPushService } from '@/server/services/impl/web-push'
import { serializeLoggedError } from '@/lib/log-error'

const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: 'p256', auth: 'auth' }

/** The shape web-push rejects with when the push service answers non-2xx. */
function pushServiceError(statusCode: number): Error & { statusCode: number; endpoint: string } {
  return Object.assign(new Error('Received unexpected response code'), {
    statusCode,
    headers: { location: sub.endpoint },
    body: `subscription ${sub.endpoint} rejected`,
    endpoint: sub.endpoint,
  })
}

describe('webPushService', () => {
  beforeEach(() => vi.clearAllMocks())

  it('prefixes the bare VAPID_EMAIL with mailto: exactly once', async () => {
    vi.resetModules()
    await import('@/server/services/impl/web-push')
    expect(mockSetVapidDetails).toHaveBeenLastCalledWith(
      'mailto:test@example.com',
      'public-key',
      'private-key',
    )
  })

  it('sends notification with correct subscription and payload', async () => {
    await webPushService.sendPush(sub, { title: 'Check-in time', body: 'How did today go?' })

    expect(mockSendNotification).toHaveBeenCalledWith(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify({ title: 'Check-in time', body: 'How did today go?', url: '/' }),
    )
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('reports a push the service took as sent', async () => {
    await expect(webPushService.sendPush(sub, { title: 'Hi', body: '' })).resolves.toBe('sent')
  })

  it('carries the tag, and hands the delivery options to web-push', async () => {
    const options = { TTL: 900, urgency: 'high', topic: 'abc', timeout: 10_000 } as const
    await webPushService.sendPush(
      sub,
      { title: 'Hi', body: '', url: '/x', tag: 'event-1' },
      options,
    )

    expect(mockSendNotification).toHaveBeenCalledWith(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify({ title: 'Hi', body: '', url: '/x', tag: 'event-1' }),
      options,
    )
  })

  it('includes custom url in payload when provided', async () => {
    await webPushService.sendPush(sub, {
      title: 'Check-in',
      body: 'Reflect',
      url: '/dashboard',
    })

    const call = mockSendNotification.mock.calls[0]!
    const payload = JSON.parse(call[1] as string) as { url: string }
    expect(payload.url).toBe('/dashboard')
  })
})

/**
 * Everything a log line must never carry: the capability URL and the keys. The
 * vendor's push host alone is not the capability URL (Node network errors name
 * it in their message), so only the full URL and its path are asserted absent.
 */
function expectNothingSecret(calls: readonly unknown[]): void {
  const logged = JSON.stringify(calls)
  expect(logged).not.toContain(sub.endpoint)
  expect(logged).not.toContain('/send/abc')
  expect(logged).not.toContain(`"${sub.p256dh}"`)
  expect(logged).not.toContain(`"${sub.auth}"`)
}

describe('webPushService on a failed send', () => {
  beforeEach(() => vi.clearAllMocks())

  it('throws, keeps the subscription, and logs when sendNotification rejects', async () => {
    mockSendNotification.mockRejectedValueOnce(new Error('Network error'))
    await expect(webPushService.sendPush(sub, { title: 'Fail', body: 'Fail' })).rejects.toThrow(
      'Network error',
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'Network error' }) },
      'Push notification failed',
    )
  })

  it('hands the error itself to the logger so its stack survives the err serializer', async () => {
    const failure = pushServiceError(500)
    mockSendNotification.mockRejectedValueOnce(failure)
    await expect(webPushService.sendPush(sub, { title: 'Fail', body: 'Fail' })).rejects.toBe(
      failure,
    )
    const [fields] = logger.error.mock.calls[0] as [{ err: unknown; statusCode: number }]
    expect(fields.err).toBe(failure)
    expect(fields.statusCode).toBe(500)
    const serialized = serializeLoggedError(fields.err) as { stack?: string; message: string }
    expect(serialized.stack).toContain('Received unexpected response code')
    expectNothingSecret([serialized])
  })

  // 403 is not "gone": a misconfigured VAPID key or JWT answers 403 for every
  // subscription, and pruning on it would delete them all.
  it.each([500, 403])(
    'throws, keeps the subscription, and logs a %i without the endpoint',
    async (statusCode) => {
      const failure = pushServiceError(statusCode)
      mockSendNotification.mockRejectedValueOnce(failure)

      await expect(webPushService.sendPush(sub, { title: 'Fail', body: 'Fail' })).rejects.toBe(
        failure,
      )
      expect(mockDelete).not.toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledWith(
        { err: failure, statusCode },
        'Push notification failed',
      )
      const [fields] = logger.error.mock.calls[0] as [{ err: unknown }]
      expectNothingSecret([serializeLoggedError(fields.err)])
    },
  )

  it('keeps the subscription when the status code is not a number', async () => {
    const failure = Object.assign(new Error('Odd'), { statusCode: '410' })
    mockSendNotification.mockRejectedValueOnce(failure)

    await expect(webPushService.sendPush(sub, { title: 'Fail', body: 'Fail' })).rejects.toBe(
      failure,
    )
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('logs only the kind of a thrown non-error', async () => {
    mockSendNotification.mockRejectedValueOnce(sub.endpoint)

    await expect(webPushService.sendPush(sub, { title: 'Fail', body: 'Fail' })).rejects.toBe(
      sub.endpoint,
    )
    expect(logger.error).toHaveBeenCalledWith(
      { err: { name: 'unknown' } },
      'Push notification failed',
    )
  })

  // 404 and 410: the push service says the subscription expired or was removed.
  it.each([404, 410])(
    'deletes exactly the stored subscription on a %i and does not throw',
    async (statusCode) => {
      mockSendNotification.mockRejectedValueOnce(pushServiceError(statusCode))

      await expect(webPushService.sendPush(sub, { title: 'Gone', body: 'Gone' })).resolves.toBe(
        'gone',
      )

      expect(mockDelete).toHaveBeenCalledWith(pushSubscriptions)
      expect(mockWhereDelete).toHaveBeenCalledWith({
        and: [
          { eq: [pushSubscriptions.endpoint, sub.endpoint] },
          { eq: [pushSubscriptions.p256dh, sub.p256dh] },
          { eq: [pushSubscriptions.auth, sub.auth] },
        ],
      })
      expect(logger.error).not.toHaveBeenCalled()
    },
  )

  it.each([404, 410])('logs a %i removal without the endpoint URL or keys', async (statusCode) => {
    mockSendNotification.mockRejectedValueOnce(pushServiceError(statusCode))

    await webPushService.sendPush(sub, { title: 'Gone', body: 'Gone' })

    const lines = [...logger.info.mock.calls, ...logger.warn.mock.calls]
    expect(lines).toHaveLength(1)
    expect(lines[0]![0]).toEqual({ statusCode })
    expectNothingSecret(lines)
  })

  it('rethrows the push error, not the delete error, when the prune fails', async () => {
    const gone = pushServiceError(410)
    mockSendNotification.mockRejectedValueOnce(gone)
    // A failed query names its statement and bound values: here, the endpoint.
    const pruneFailure = Object.assign(new Error(`Failed query: delete ${sub.endpoint}`), {
      name: 'DrizzleQueryError',
      params: [sub.endpoint, sub.p256dh, sub.auth],
    })
    mockWhereDelete.mockRejectedValueOnce(pruneFailure)

    await expect(webPushService.sendPush(sub, { title: 'Gone', body: 'Gone' })).rejects.toBe(gone)
    expect(logger.error).toHaveBeenCalledWith(
      { statusCode: 410, err: { name: 'DrizzleQueryError' } },
      'Pruning a gone push subscription failed',
    )
    expectNothingSecret(logger.error.mock.calls)
  })
})

describe('webPushService on an endpoint that is not a supported push service', () => {
  beforeEach(() => vi.clearAllMocks())

  const refused = { ...sub, endpoint: 'https://push.example.com/send/abc' }

  it.each([
    ['another host', refused.endpoint, 'push.example.com'],
    ['a lookalike host', 'https://push.apple.com.evil.test/send/abc', 'push.apple.com.evil.test'],
    ['another port', 'https://fcm.googleapis.com:8443/send/abc', 'fcm.googleapis.com'],
    ['plain http', 'http://fcm.googleapis.com/send/abc', 'fcm.googleapis.com'],
    ['text that is not a URL', '/send/abc', undefined],
  ])('deletes exactly the stored row and sends nothing (%s)', async (_name, endpoint, pushHost) => {
    await expect(
      webPushService.sendPush({ ...sub, endpoint }, { title: 'No', body: 'No' }),
    ).resolves.toBe('gone')

    expect(mockSendNotification).not.toHaveBeenCalled()
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledWith(pushSubscriptions)
    expect(mockWhereDelete).toHaveBeenCalledWith({
      and: [
        { eq: [pushSubscriptions.endpoint, endpoint] },
        { eq: [pushSubscriptions.p256dh, sub.p256dh] },
        { eq: [pushSubscriptions.auth, sub.auth] },
      ],
    })
    expect(logger.warn).toHaveBeenCalledWith(
      { pushHost },
      'Push subscription is not on a supported push service; removed',
    )
    expect(logger.error).not.toHaveBeenCalled()
    expectNothingSecret(logger.warn.mock.calls)
  })

  it('sends nothing and throws an error naming no endpoint when the delete fails', async () => {
    const pruneFailure = Object.assign(new Error(`Failed query: delete ${refused.endpoint}`), {
      name: 'DrizzleQueryError',
      params: [refused.endpoint, refused.p256dh, refused.auth],
    })
    mockWhereDelete.mockRejectedValueOnce(pruneFailure)

    const thrown: unknown = await webPushService
      .sendPush(refused, { title: 'No', body: 'No' })
      .catch((err: unknown) => err)

    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toBe('Unsupported push service')
    expect((thrown as Error).cause).toBeUndefined()
    expect(mockSendNotification).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { pushHost: 'push.example.com', err: { name: 'DrizzleQueryError' } },
      'Removing an unsupported push subscription failed',
    )
    expectNothingSecret(logger.error.mock.calls)
  })
})
