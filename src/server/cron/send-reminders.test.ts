// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClaimedReminder, ReminderDevice } from './reminder-claims'

const m = vi.hoisted(() => ({
  readGate: vi.fn(),
  writeNextDue: vi.fn(),
  claimDueReminders: vi.fn(),
  nextReminderDue: vi.fn(),
  reminderDevices: vi.fn(),
  releaseReminders: vi.fn(),
  standingSends: vi.fn(),
  noteReminderActivity: vi.fn(),
  sendPush: vi.fn(),
  getNotificationService: vi.fn(),
  reportError: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/redis', () => ({ noteReminderActivity: m.noteReminderActivity }))
vi.mock('@/lib/report-error', () => ({ reportError: m.reportError }))
vi.mock('@/lib/logger', () => ({ logger: { info: m.info, error: m.error } }))
vi.mock('@/server/services', () => ({ getNotificationService: m.getNotificationService }))
vi.mock('./reminder-gate', () => ({ readGate: m.readGate, writeNextDue: m.writeNextDue }))
vi.mock('./reminder-claims', async (original) => ({
  ...(await original<typeof import('./reminder-claims')>()),
  claimDueReminders: m.claimDueReminders,
  nextReminderDue: m.nextReminderDue,
  reminderDevices: m.reminderDevices,
  releaseReminders: m.releaseReminders,
  standingSends: m.standingSends,
}))

import { maxDuration } from '@/app/api/cron/send-reminders/route'
import { ACTIVITY_NOTE_TIMEOUT_MS } from '@/lib/reminder-activity'
import {
  RELEASE_RETRY_WAIT_MS,
  SEND_BUDGET_MS,
  SEND_CONCURRENCY,
  SEND_TIMEOUT_MS,
  SNAPSHOT_MAX_AGE_MS,
  sendReminders,
} from './send-reminders'

const NOW = new Date('2026-12-22T09:00:00.000Z')
const EVENT = '5a000000-0000-4000-8000-00000000005a'
const at = (minutes: number): Date => new Date(NOW.getTime() + minutes * 60_000)
const NOTHING = {
  queried: 0,
  claimed: 0,
  sent: 0,
  gone: 0,
  failed: 0,
  refused: 0,
  skipped: 0,
  released: 0,
}

const RELEASE_FAILURE = [{ errorName: 'RangeError' }, 'Could not release the reminder claims']

function reminder(over: Partial<ClaimedReminder> = {}): ClaimedReminder {
  return { id: EVENT, userId: 'u1', title: 'Secret plan', startAt: at(5), endAt: at(50), ...over }
}

function device(name: string, userId = 'u1'): ReminderDevice {
  return {
    userId,
    endpoint: `https://push.test/${name}`,
    p256dh: 'p',
    auth: 'a',
    timeZone: 'Etc/UTC',
    use24h: true,
  }
}

function status(statusCode: number): Error {
  return Object.assign(new Error('Received unexpected response code'), { statusCode })
}

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset()
  vi.useFakeTimers({ now: NOW })
  m.readGate.mockResolvedValue('query')
  m.claimDueReminders.mockResolvedValue([reminder()])
  m.nextReminderDue.mockResolvedValue(at(20))
  m.reminderDevices.mockResolvedValue([device('a')])
  m.releaseReminders.mockImplementation((ids: readonly string[]) => Promise.resolve(ids.length))
  m.standingSends.mockImplementation(async () =>
    ((await m.reminderDevices()) as ReminderDevice[]).map(({ endpoint }) => ({
      id: EVENT,
      endpoint,
    })),
  )
  m.sendPush.mockResolvedValue('sent')
  m.getNotificationService.mockResolvedValue({ sendPush: m.sendPush })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('sendReminders and the gate', () => {
  it('touches no Postgres when the gate says skip', async () => {
    m.readGate.mockResolvedValue('skip')
    await expect(sendReminders()).resolves.toEqual(NOTHING)
    expect(m.claimDueReminders).not.toHaveBeenCalled()
    expect(m.nextReminderDue).not.toHaveBeenCalled()
    expect(m.writeNextDue).not.toHaveBeenCalled()
  })

  it('leaves a marker computed at the start of the run', async () => {
    m.nextReminderDue.mockImplementation(async () => {
      vi.setSystemTime(at(1))
      return at(20)
    })
    await sendReminders()
    expect(m.writeNextDue).toHaveBeenCalledExactlyOnceWith(at(20), NOW)
  })

  it('still sends when Redis is unavailable, and does not try it again', async () => {
    m.readGate.mockResolvedValue('unavailable')
    await expect(sendReminders()).resolves.toMatchObject({ queried: 1, claimed: 1, sent: 1 })
    expect(m.writeNextDue).not.toHaveBeenCalled()
  })
})

describe('sendReminders sending', () => {
  it('sends the payload with its delivery options', async () => {
    m.reminderDevices.mockResolvedValue([device('a')])
    await expect(sendReminders()).resolves.toEqual({ ...NOTHING, queried: 1, claimed: 1, sent: 1 })
    expect(m.sendPush).toHaveBeenCalledExactlyOnceWith(
      { endpoint: 'https://push.test/a', p256dh: 'p', auth: 'a' },
      {
        title: 'Secret plan',
        body: 'Starts at 09:05',
        url: `/sessions/${EVENT}`,
        tag: EVENT,
      },
      {
        TTL: 15 * 60,
        urgency: 'high',
        topic: '5a00000000004000800000000000005a',
        timeout: SEND_TIMEOUT_MS,
      },
    )
  })

  it('sends at most a set number of pushes at once', async () => {
    const total = SEND_CONCURRENCY * 2 + 3
    m.reminderDevices.mockResolvedValue(Array.from({ length: total }, (_, i) => device(`${i}`)))
    let open = 0
    let most = 0
    m.sendPush.mockImplementation(async () => {
      open += 1
      most = Math.max(most, open)
      await new Promise((resolve) => setTimeout(resolve, 100))
      open -= 1
      return 'sent'
    })
    const run = sendReminders()
    await vi.runAllTimersAsync()
    await expect(run).resolves.toMatchObject({ sent: total })
    expect(most).toBe(SEND_CONCURRENCY)
  })

  it('logs counts only, and nothing when nothing was due', async () => {
    await sendReminders()
    expect(m.info).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(m.info.mock.calls)).not.toMatch(/Secret|push\.test/)
    m.claimDueReminders.mockResolvedValue([])
    m.reminderDevices.mockResolvedValue([])
    await sendReminders()
    expect(m.info).toHaveBeenCalledTimes(1)
  })
})

describe('sendReminders after a failed send', () => {
  it.each([
    ['a network error', new Error('ECONNRESET')],
    ['a 429', status(429)],
    ['a 500', status(500)],
    ['a 503', status(503)],
  ])('releases the claim on %s, noting activity first', async (_label, error) => {
    m.sendPush.mockRejectedValue(error)
    await expect(sendReminders()).resolves.toMatchObject({ sent: 0, failed: 1, released: 1 })
    expect(m.releaseReminders).toHaveBeenCalledExactlyOnceWith([EVENT], NOW)
    expect(m.noteReminderActivity.mock.invocationCallOrder[0]).toBeLessThan(
      m.releaseReminders.mock.invocationCallOrder[0] ?? 0,
    )
    expect(m.reportError).not.toHaveBeenCalled()
  })

  it('gives up on a push service that never answers', async () => {
    m.sendPush.mockReturnValue(new Promise(() => {}))
    const run = sendReminders()
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS)
    await expect(run).resolves.toMatchObject({ failed: 1, released: 1 })
  })

  it('keeps the claim when one device got it', async () => {
    m.reminderDevices.mockResolvedValue([device('a'), device('b')])
    m.sendPush.mockRejectedValueOnce(status(503))
    await expect(sendReminders()).resolves.toMatchObject({ sent: 1, failed: 1, released: 0 })
    expect(m.releaseReminders).not.toHaveBeenCalled()
  })

  it('keeps the claim when every device is gone, pruned or not', async () => {
    m.reminderDevices.mockResolvedValue([device('a'), device('b'), device('c')])
    m.sendPush
      .mockResolvedValueOnce('gone')
      .mockRejectedValueOnce(status(410))
      .mockRejectedValueOnce(status(404))
    await expect(sendReminders()).resolves.toMatchObject({ gone: 3, failed: 0, released: 0 })
    expect(m.releaseReminders).not.toHaveBeenCalled()
  })

  it('releases when the only devices left failed for a while', async () => {
    m.reminderDevices.mockResolvedValue([device('a'), device('b')])
    m.sendPush.mockResolvedValueOnce('gone').mockRejectedValueOnce(status(503))
    await expect(sendReminders()).resolves.toMatchObject({ gone: 1, failed: 1, released: 1 })
  })

  it.each([401, 403, 400])('keeps the claim on a %i and reports it once', async (code) => {
    m.reminderDevices.mockResolvedValue([device('a'), device('b')])
    m.sendPush.mockRejectedValue(status(code))
    await expect(sendReminders()).resolves.toMatchObject({ refused: 2, released: 0 })
    expect(m.releaseReminders).not.toHaveBeenCalled()
    expect(m.reportError).toHaveBeenCalledTimes(1)
    expect(String(m.reportError.mock.calls[0]?.[0])).not.toMatch(/Secret|push\.test/)
  })

  it("releases one event's claim without touching another's", async () => {
    m.claimDueReminders.mockResolvedValue([reminder(), reminder({ id: 'e2', userId: 'u2' })])
    m.reminderDevices.mockResolvedValue([device('a'), device('b', 'u2')])
    m.sendPush.mockImplementation((to: { endpoint: string }) =>
      to.endpoint.endsWith('/b') ? Promise.reject(status(503)) : Promise.resolve('sent'),
    )
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 2, sent: 1, released: 1 })
    expect(m.releaseReminders).toHaveBeenCalledExactlyOnceWith(['e2'], NOW)
  })

  it('starts no send past the cutoff, or once the run has used its time', async () => {
    m.reminderDevices.mockImplementation(async () => {
      vi.setSystemTime(at(15))
      return [device('a')]
    })
    await expect(sendReminders()).resolves.toMatchObject({ failed: 1, released: 1 })

    vi.setSystemTime(NOW)
    m.claimDueReminders.mockResolvedValue([reminder({ startAt: at(30) })])
    m.reminderDevices.mockImplementation(async () => {
      vi.setSystemTime(NOW.getTime() + SEND_BUDGET_MS)
      return [device('a')]
    })
    await expect(sendReminders()).resolves.toMatchObject({ failed: 1, released: 1 })
    expect(m.sendPush).not.toHaveBeenCalled()
  })

  it.each(['reminderDevices', 'nextReminderDue'] as const)(
    'releases every claim and throws when %s fails before anything was sent',
    async (step) => {
      m[step].mockRejectedValue(new Error('db down'))
      await expect(sendReminders()).rejects.toThrow('db down')
      expect(m.releaseReminders).toHaveBeenCalledExactlyOnceWith([EVENT], NOW)
      expect(m.sendPush).not.toHaveBeenCalled()
    },
  )

  it('throws the first error when the release fails twice too, and logs those by name only', async () => {
    m.reminderDevices.mockRejectedValue(new Error('first'))
    m.releaseReminders.mockRejectedValue(new RangeError(`second ${EVENT}`))
    const run = expect(sendReminders()).rejects.toThrow('first')
    await vi.runAllTimersAsync()
    await run
    expect(m.releaseReminders).toHaveBeenCalledTimes(2)
    expect(m.error.mock.calls).toEqual([RELEASE_FAILURE, RELEASE_FAILURE])
  })

  it('tries a failed release once more, after a short wait', async () => {
    m.sendPush.mockRejectedValue(status(503))
    m.releaseReminders.mockRejectedValueOnce(new RangeError(`params: ${EVENT}`))
    const run = sendReminders()
    await vi.advanceTimersByTimeAsync(RELEASE_RETRY_WAIT_MS - 1)
    expect(m.releaseReminders).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(run).resolves.toMatchObject({ failed: 1, released: 1 })
    expect(m.releaseReminders.mock.calls).toEqual([
      [[EVENT], NOW],
      [[EVENT], NOW],
    ])
    expect(m.error.mock.calls).toEqual([RELEASE_FAILURE])
  })

  it('fails the run when the second release fails too, and tries no third', async () => {
    m.sendPush.mockRejectedValue(status(503))
    m.releaseReminders.mockRejectedValue(new RangeError('still down'))
    const run = expect(sendReminders()).rejects.toThrow('still down')
    await vi.runAllTimersAsync()
    await run
    expect(m.releaseReminders).toHaveBeenCalledTimes(2)
    expect(m.error.mock.calls).toEqual([RELEASE_FAILURE, RELEASE_FAILURE])
  })

  it('claims nothing when there is no notification service', async () => {
    m.getNotificationService.mockRejectedValue(new Error('no service'))
    await expect(sendReminders()).rejects.toThrow('no service')
    expect(m.claimDueReminders).not.toHaveBeenCalled()
  })

  it('starts no send in the last second before the cutoff, mid-run', async () => {
    const total = SEND_CONCURRENCY + 1
    m.claimDueReminders.mockResolvedValue([reminder({ endAt: new Date(NOW.getTime() + 8000) })])
    m.reminderDevices.mockResolvedValue(Array.from({ length: total }, (_, i) => device(`${i}`)))
    m.sendPush.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve('sent'), 7500)),
    )
    const run = sendReminders()
    await vi.runAllTimersAsync()
    await expect(run).resolves.toMatchObject({ sent: SEND_CONCURRENCY, failed: 1 })
    expect(m.sendPush).toHaveBeenCalledTimes(SEND_CONCURRENCY)
  })
})

describe("the run's time", () => {
  it('stops starting sends inside the one-minute cadence', () => {
    expect(SEND_BUDGET_MS).toBe(50_000)
  })

  it('leaves the route room for the last send, the note and two tries at the release', () => {
    const RELEASE_MS = 1500
    expect(maxDuration * 1000).toBeGreaterThanOrEqual(
      SEND_BUDGET_MS +
        SEND_TIMEOUT_MS +
        ACTIVITY_NOTE_TIMEOUT_MS +
        RELEASE_RETRY_WAIT_MS +
        2 * RELEASE_MS,
    )
  })
})

describe('sendReminders on a slow run', () => {
  /** The reads before the first send take this long. */
  function readsTake(ms: number): void {
    m.reminderDevices.mockImplementation(async () => {
      vi.setSystemTime(NOW.getTime() + ms)
      return [device('a'), device('b')]
    })
  }

  it('sends on what it read while that is five seconds old or less', async () => {
    expect(SNAPSHOT_MAX_AGE_MS).toBe(5000)
    readsTake(SNAPSHOT_MAX_AGE_MS)
    await expect(sendReminders()).resolves.toMatchObject({ sent: 2 })
    expect(m.standingSends).not.toHaveBeenCalled()
  })

  it('checks once for every worker, and skips a send that no longer stands', async () => {
    readsTake(SNAPSHOT_MAX_AGE_MS + 1)
    m.standingSends.mockResolvedValue([
      { id: 'another', endpoint: 'https://push.test/a' },
      { id: EVENT, endpoint: 'https://push.test/b' },
    ])
    await expect(sendReminders()).resolves.toMatchObject({ sent: 1, skipped: 1, failed: 0 })
    expect(m.standingSends).toHaveBeenCalledExactlyOnceWith([EVENT], NOW)
    expect(m.sendPush.mock.calls.map(([to]) => (to as { endpoint: string }).endpoint)).toEqual([
      'https://push.test/b',
    ])
  })

  it('releases the claim when every send was skipped', async () => {
    readsTake(SNAPSHOT_MAX_AGE_MS + 1)
    m.standingSends.mockResolvedValue([])
    await expect(sendReminders()).resolves.toMatchObject({ skipped: 2, released: 1 })
    expect(m.releaseReminders).toHaveBeenCalledExactlyOnceWith([EVENT], NOW)
  })

  it.each([
    ['releases', 'gone', 1],
    ['keeps', 'sent', 0],
  ] as const)(
    '%s the claim when one was skipped and the other %s',
    async (_v, outcome, released) => {
      readsTake(SNAPSHOT_MAX_AGE_MS + 1)
      m.standingSends.mockResolvedValue([{ id: EVENT, endpoint: 'https://push.test/b' }])
      m.sendPush.mockResolvedValue(outcome)
      await expect(sendReminders()).resolves.toMatchObject({ skipped: 1, [outcome]: 1, released })
    },
  )

  it('checks again each time the last check is too old', async () => {
    m.reminderDevices.mockResolvedValue(
      Array.from({ length: SEND_CONCURRENCY * 3 }, (_, i) => device(`${i}`)),
    )
    m.sendPush.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve('sent'), SNAPSHOT_MAX_AGE_MS + 1)),
    )
    const run = sendReminders()
    await vi.runAllTimersAsync()
    await expect(run).resolves.toMatchObject({ sent: SEND_CONCURRENCY * 3 })
    expect(m.standingSends).toHaveBeenCalledTimes(2)
  })

  it('sends nothing when the check fails, and releases the claim', async () => {
    readsTake(SNAPSHOT_MAX_AGE_MS + 1)
    m.standingSends.mockRejectedValue(new RangeError(`params: ${EVENT}`))
    await expect(sendReminders()).resolves.toMatchObject({ sent: 0, failed: 2, released: 1 })
    expect(m.sendPush).not.toHaveBeenCalled()
    expect(m.error).toHaveBeenCalledExactlyOnceWith(
      { errorName: 'RangeError' },
      'Could not check the reminders again',
    )
  })
})
