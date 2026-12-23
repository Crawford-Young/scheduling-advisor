// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const redis = vi.hoisted(() => ({ mget: vi.fn(), set: vi.fn() }))
const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/redis', () => ({ redis }))
vi.mock('@/lib/report-error', () => ({ reportError }))

import { REMINDER_ACTIVITY_KEY } from '@/lib/reminder-activity'
import {
  ACTIVITY_SETTLE_MS,
  GATE_TIMEOUT_MS,
  MARKER_TTL_MS,
  NEXT_DUE_KEY,
  readGate,
  writeNextDue,
} from './reminder-gate'

const NOW = new Date('2026-12-22T09:00:00.000Z')
const MINUTE = 60_000
const at = (minutes: number): number => NOW.getTime() + minutes * MINUTE

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW })
  redis.set.mockResolvedValue('OK')
})

afterEach(() => {
  vi.useRealTimers()
})

describe('readGate', () => {
  it('reads the marker and the last activity in one command', async () => {
    redis.mget.mockResolvedValueOnce([null, null])
    await readGate(NOW)
    expect(redis.mget).toHaveBeenCalledExactlyOnceWith(NEXT_DUE_KEY, REMINDER_ACTIVITY_KEY)
  })

  it.each<[string, unknown, unknown, string]>([
    ['the marker is missing', null, null, 'query'],
    ['the marker is not one of ours', { dueAt: 'soon' }, null, 'query'],
    ['the marker time is ahead', { dueAt: at(1), computedAt: at(-1) }, null, 'skip'],
    ['the marker time has come', { dueAt: at(0), computedAt: at(-1) }, null, 'query'],
    ['the marker time has passed', { dueAt: at(-1), computedAt: at(-2) }, null, 'query'],
    [
      'someone was active after the marker was computed',
      { dueAt: at(9), computedAt: at(-20) },
      at(-10),
      'query',
    ],
    [
      'a write may still have been in flight when the marker was computed',
      { dueAt: at(9), computedAt: at(-1) },
      at(-1) - ACTIVITY_SETTLE_MS + 1,
      'query',
    ],
    [
      'the last activity had settled before the marker was computed',
      { dueAt: at(9), computedAt: at(-1) },
      at(-1) - ACTIVITY_SETTLE_MS,
      'skip',
    ],
    [
      'the activity value is not a time',
      { dueAt: at(9), computedAt: at(-1) },
      'yesterday',
      'query',
    ],
  ])('when %s', async (_label, marker, activity, expected) => {
    redis.mget.mockResolvedValueOnce([marker, activity])
    await expect(readGate(NOW)).resolves.toBe(expected)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('says Redis is unavailable, reported once by its kind only, when the read fails', async () => {
    redis.mget.mockRejectedValueOnce(new Error('command was: MGET secret'))
    await expect(readGate(NOW)).resolves.toBe('unavailable')
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(String(reportError.mock.calls[0]?.[0])).not.toContain('secret')
  })

  it('does not wait for a Redis that never answers', async () => {
    redis.mget.mockReturnValueOnce(new Promise(() => {}))
    const gate = readGate(NOW)
    await vi.advanceTimersByTimeAsync(GATE_TIMEOUT_MS)
    await expect(gate).resolves.toBe('unavailable')
  })
})

describe('ACTIVITY_SETTLE_MS', () => {
  it('is the longest writing route plus the note interval: 360 seconds', () => {
    expect(ACTIVITY_SETTLE_MS).toBe(360_000)
  })
})

describe('writeNextDue', () => {
  it('stores the next due time with the moment it was computed, for 30 minutes', async () => {
    await writeNextDue(new Date(at(5)), NOW)
    expect(MARKER_TTL_MS).toBe(30 * MINUTE)
    expect(redis.set).toHaveBeenCalledExactlyOnceWith(
      NEXT_DUE_KEY,
      { dueAt: at(5), computedAt: NOW.getTime() },
      { px: MARKER_TTL_MS },
    )
  })

  it('stores the end of its own life when nothing is coming up', async () => {
    await writeNextDue(null, NOW)
    expect(redis.set.mock.calls[0]?.[1]).toEqual({
      dueAt: NOW.getTime() + MARKER_TTL_MS,
      computedAt: NOW.getTime(),
    })
  })

  it('does not wait for a Redis that never answers the write', async () => {
    redis.set.mockReturnValueOnce(new Promise(() => {}))
    const written = vi.fn()
    const write = writeNextDue(null, NOW).then(written)
    await vi.advanceTimersByTimeAsync(GATE_TIMEOUT_MS)
    expect(written).toHaveBeenCalledTimes(1)
    await write
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it('reports a failed write and carries on', async () => {
    redis.set.mockRejectedValueOnce(new Error('down'))
    await expect(writeNextDue(null, NOW)).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})
