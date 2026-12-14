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

const sub = { endpoint: 'https://fcm.example.com/send/abc', p256dh: 'p256', auth: 'auth' }

/** The shape web-push rejects with when the push service answers non-2xx. */
function pushServiceError(statusCode: number): Error & { statusCode: number; endpoint: string } {
  return Object.assign(new Error('Received unexpected response code'), {
    statusCode,
    endpoint: sub.endpoint,
  })
}

describe('webPushService', () => {
  beforeEach(() => vi.clearAllMocks())

  it('sends notification with correct subscription and payload', async () => {
    await webPushService.sendPush(sub, { title: 'Check-in time', body: 'How did today go?' })

    expect(mockSendNotification).toHaveBeenCalledWith(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify({ title: 'Check-in time', body: 'How did today go?', url: '/' }),
    )
    expect(mockDelete).not.toHaveBeenCalled()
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

  it('throws, keeps the subscription, and logs when sendNotification rejects', async () => {
    mockSendNotification.mockRejectedValueOnce(new Error('Network error'))
    await expect(webPushService.sendPush(sub, { title: 'Fail', body: 'Fail' })).rejects.toThrow(
      'Network error',
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('throws, keeps the subscription, and logs on a 500 from the push service', async () => {
    const failure = pushServiceError(500)
    mockSendNotification.mockRejectedValueOnce(failure)

    await expect(webPushService.sendPush(sub, { title: 'Fail', body: 'Fail' })).rejects.toBe(
      failure,
    )
    expect(mockDelete).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('keeps the subscription when the status code is not a number', async () => {
    const failure = Object.assign(new Error('Odd'), { statusCode: '410' })
    mockSendNotification.mockRejectedValueOnce(failure)

    await expect(webPushService.sendPush(sub, { title: 'Fail', body: 'Fail' })).rejects.toBe(
      failure,
    )
    expect(mockDelete).not.toHaveBeenCalled()
  })

  // 404 and 410: the subscription expired or was removed; 403: it is bound to
  // another VAPID key (a rotated key pair).
  it.each([404, 410, 403])(
    'deletes exactly the stored subscription on a %i and does not throw',
    async (statusCode) => {
      mockSendNotification.mockRejectedValueOnce(pushServiceError(statusCode))

      await expect(
        webPushService.sendPush(sub, { title: 'Gone', body: 'Gone' }),
      ).resolves.toBeUndefined()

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

  it.each([404, 410, 403])(
    'logs a %i removal without the endpoint URL or keys',
    async (statusCode) => {
      mockSendNotification.mockRejectedValueOnce(pushServiceError(statusCode))

      await webPushService.sendPush(sub, { title: 'Gone', body: 'Gone' })

      const lines = [...logger.info.mock.calls, ...logger.warn.mock.calls]
      expect(lines).toHaveLength(1)
      expect(lines[0]![0]).toEqual({ statusCode })
      const logged = JSON.stringify(lines)
      expect(logged).not.toContain(sub.endpoint)
      expect(logged).not.toContain('fcm.example.com')
      expect(logged).not.toContain(`"${sub.p256dh}"`)
      expect(logged).not.toContain(`"${sub.auth}"`)
    },
  )
})
