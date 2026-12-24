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
  releaseStamped: vi.fn(),
  standingSends: vi.fn(),
  noteReminderActivity: vi.fn(),
  sendPush: vi.fn(),
  getNotificationService: vi.fn(),
  reportError: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/redis', () => ({ noteReminderActivity: m.noteReminderActivity, redis: {} }))
vi.mock('@/lib/report-error', () => ({ reportError: m.reportError }))
vi.mock('@/lib/logger', () => ({ logger: { info: m.info, error: m.error } }))
vi.mock('@/server/services', () => ({ getNotificationService: m.getNotificationService }))
vi.mock('./reminder-gate', async (original) => ({
  ...(await original<typeof import('./reminder-gate')>()),
  readGate: m.readGate,
  writeNextDue: m.writeNextDue,
}))
vi.mock('./reminder-claims', async (original) => ({
  ...(await original<typeof import('./reminder-claims')>()),
  claimDueReminders: m.claimDueReminders,
  nextReminderDue: m.nextReminderDue,
  reminderDevices: m.reminderDevices,
  releaseReminders: m.releaseReminders,
  releaseStamped: m.releaseStamped,
  standingSends: m.standingSends,
}))

import { maxDuration } from '@/app/api/cron/send-reminders/route'
import { ACTIVITY_NOTE_TIMEOUT_MS } from '@/lib/reminder-activity'
import { GATE_TIMEOUT_MS } from './reminder-gate'
import {
  CLAIM_TIMEOUT_MS,
  QUERY_TIMEOUT_MS,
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

/** Never answers. */
const hangs = (): Promise<never> => new Promise(() => {})

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset()
  vi.useFakeTimers({ now: NOW })
  m.readGate.mockResolvedValue('query')
  m.claimDueReminders.mockResolvedValue([reminder()])
  m.nextReminderDue.mockResolvedValue(at(20))
  m.reminderDevices.mockResolvedValue([device('a')])
  m.releaseReminders.mockImplementation((ids: readonly string[]) => Promise.resolve(ids.length))
  m.releaseStamped.mockResolvedValue(1)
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

  it("starts another person's push at once while one device hangs", async () => {
    m.claimDueReminders.mockResolvedValue([reminder(), reminder({ id: 'e2', userId: 'u2' })])
    m.reminderDevices.mockResolvedValue([
      ...Array.from({ length: 20 }, (_, i) => device(`${i}`)),
      device('other', 'u2'),
    ])
    const started: string[] = []
    m.sendPush.mockImplementation(({ endpoint }: { endpoint: string }) => {
      started.push(endpoint)
      return endpoint.endsWith('/0') ? new Promise(() => {}) : Promise.resolve('sent')
    })
    const run = sendReminders()
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1)
    expect(started).toContain('https://push.test/other')
    await vi.runAllTimersAsync()
    await expect(run).resolves.toMatchObject({ sent: 20, failed: 1, released: 0 })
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

  it('gives back whatever holds its stamp, noting activity first, when the claim fails', async () => {
    const lost = new Error('answer lost')
    m.claimDueReminders.mockRejectedValue(lost)
    m.releaseStamped.mockRejectedValueOnce(new RangeError(`params: ${EVENT}`))
    const run = expect(sendReminders()).rejects.toBe(lost)
    await vi.runAllTimersAsync()
    await run
    expect(m.releaseStamped.mock.calls).toEqual([[NOW], [NOW]])
    expect(m.noteReminderActivity).toHaveBeenCalledTimes(1)
    expect(m.noteReminderActivity.mock.invocationCallOrder[0]).toBeLessThan(
      m.releaseStamped.mock.invocationCallOrder[0] ?? 0,
    )
    expect(m.error.mock.calls).toEqual([RELEASE_FAILURE])
    expect(m.reminderDevices).not.toHaveBeenCalled()
  })

  it("throws the claim's error when that release fails twice too", async () => {
    const lost = new Error('answer lost')
    m.claimDueReminders.mockRejectedValue(lost)
    m.releaseStamped.mockRejectedValue(new RangeError('still down'))
    const run = expect(sendReminders()).rejects.toBe(lost)
    await vi.runAllTimersAsync()
    await run
    expect(m.releaseStamped).toHaveBeenCalledTimes(2)
  })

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

  /** Answers `value` after `ms`: at a step's own deadline, the slowest it can be. */
  const slow = (ms: number, value?: unknown) => (): Promise<unknown> =>
    new Promise((resolve) => setTimeout(() => resolve(value), ms))

  it('ends inside the route limit even when every step takes as long as it may', async () => {
    m.readGate.mockImplementation(slow(GATE_TIMEOUT_MS, 'query'))
    m.claimDueReminders.mockImplementation(
      slow(CLAIM_TIMEOUT_MS - 1, [reminder({ endAt: at(90) })]),
    )
    // More than the time allows, so only the budget ends the sending.
    const devices = Array.from({ length: SEND_CONCURRENCY * 5 }, (_, i) => device(`${i}`))
    m.reminderDevices.mockImplementation(slow(QUERY_TIMEOUT_MS - 1, devices))
    m.nextReminderDue.mockImplementation(slow(QUERY_TIMEOUT_MS - 1, at(20)))
    m.writeNextDue.mockImplementation(slow(GATE_TIMEOUT_MS))
    m.standingSends.mockResolvedValue(devices.map(({ endpoint }) => ({ id: EVENT, endpoint })))
    m.sendPush.mockImplementation(hangs)
    m.noteReminderActivity.mockImplementation(slow(ACTIVITY_NOTE_TIMEOUT_MS))
    m.releaseReminders.mockImplementation(hangs)
    const run = expect(sendReminders()).rejects.toThrow('Release timed out')
    await vi.runAllTimersAsync()
    await run

    const worst =
      SEND_BUDGET_MS +
      SEND_TIMEOUT_MS +
      ACTIVITY_NOTE_TIMEOUT_MS +
      2 * QUERY_TIMEOUT_MS +
      RELEASE_RETRY_WAIT_MS
    const took = Date.now() - NOW.getTime()
    expect(took).toBeLessThanOrEqual(worst)
    expect(took).toBeGreaterThan(worst - 100)
    expect(worst).toBeLessThanOrEqual(maxDuration * 1000)
    // A check that hangs is over before a push that does.
    expect(QUERY_TIMEOUT_MS).toBeLessThanOrEqual(SEND_TIMEOUT_MS)
  })

  it('is through every read before the budget for sending runs out', () => {
    expect(
      GATE_TIMEOUT_MS + CLAIM_TIMEOUT_MS + 2 * QUERY_TIMEOUT_MS + GATE_TIMEOUT_MS,
    ).toBeLessThan(SEND_BUDGET_MS)
  })
})

describe('sendReminders on a database that never answers', () => {
  it('gives up on the claim, and gives back what it may have stamped', async () => {
    m.claimDueReminders.mockImplementation(hangs)
    const run = expect(sendReminders()).rejects.toThrow('Claim timed out')
    await vi.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS)
    await run
    expect(m.releaseStamped).toHaveBeenCalledExactlyOnceWith(NOW)
  })

  it.each([
    ['reminderDevices', 'Device read timed out'],
    ['nextReminderDue', 'Next due read timed out'],
  ] as const)('gives up on %s, and releases every claim', async (step, message) => {
    m[step].mockImplementation(hangs)
    const run = expect(sendReminders()).rejects.toThrow(message)
    await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS)
    await run
    expect(m.releaseReminders).toHaveBeenCalledExactlyOnceWith([EVENT], NOW)
    expect(m.sendPush).not.toHaveBeenCalled()
  })

  it('gives up on the check, and releases the claim', async () => {
    m.reminderDevices.mockImplementation(async () => {
      vi.setSystemTime(NOW.getTime() + SNAPSHOT_MAX_AGE_MS + 1)
      return [device('a')]
    })
    m.standingSends.mockImplementation(hangs)
    const run = sendReminders()
    await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS)
    await expect(run).resolves.toMatchObject({ sent: 0, failed: 1, released: 1 })
    expect(m.sendPush).not.toHaveBeenCalled()
  })

  it('tries a release that hangs once more', async () => {
    m.sendPush.mockRejectedValue(status(503))
    m.releaseReminders.mockImplementationOnce(hangs)
    const run = sendReminders()
    await vi.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS + RELEASE_RETRY_WAIT_MS)
    await expect(run).resolves.toMatchObject({ failed: 1, released: 1 })
    expect(m.releaseReminders).toHaveBeenCalledTimes(2)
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

  it('checks nothing more once the run has used its time', async () => {
    readsTake(SEND_BUDGET_MS)
    await expect(sendReminders()).resolves.toMatchObject({ failed: 2, released: 1 })
    expect(m.standingSends).not.toHaveBeenCalled()
  })

  it('starts no send when its check ends after the time is used', async () => {
    readsTake(SEND_BUDGET_MS - 1)
    m.standingSends.mockImplementation(async () => {
      vi.setSystemTime(NOW.getTime() + SEND_BUDGET_MS)
      return [
        { id: EVENT, endpoint: 'https://push.test/a' },
        { id: EVENT, endpoint: 'https://push.test/b' },
      ]
    })
    await expect(sendReminders()).resolves.toMatchObject({ failed: 2, released: 1 })
    expect(m.sendPush).not.toHaveBeenCalled()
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
