import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/redis', () => ({
  redis: { set: vi.fn(), eval: vi.fn(), get: vi.fn() },
}))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

import { redis } from '@/lib/redis'
import { reportError } from '@/lib/report-error'
import { REPLY_PENDING_WINDOW_MS } from '@/lib/chat/reply-pending'
import {
  CHAT_TURN_LOCK_TTL_MS,
  acquireChatTurnLock,
  getChatTurnInFlight,
  type ChatTurnLock,
} from './chat-turn-lock'

const USER = 'user-1'
const CONVO = '6f1c2a9e-3b7d-4e21-9c5a-1d2e3f4a5b6c'
const KEY = `chat-turn:${USER}`

// The value the lock was set with, as Redis would hold it.
function storedValue(): string {
  return vi.mocked(redis.set).mock.calls.at(-1)![1] as string
}

async function held(): Promise<Extract<ChatTurnLock, { status: 'held' }>> {
  vi.mocked(redis.set).mockResolvedValueOnce('OK')
  const lock = await acquireChatTurnLock(USER, CONVO)
  if (lock.status !== 'held') throw new Error('expected the lock to be held')
  return lock
}

describe('the chat turn lock (cybond-specs#48)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('outlives the reply-pending window, so only a turn that cannot still run is freed', () => {
    expect(CHAT_TURN_LOCK_TTL_MS).toBeGreaterThan(REPLY_PENDING_WINDOW_MS)
  })

  describe('acquire', () => {
    it('sets the user key only if it is absent, with the TTL, and holds it', async () => {
      const lock = await held()
      expect(lock.status).toBe('held')
      expect(redis.set).toHaveBeenCalledWith(KEY, expect.any(String), {
        nx: true,
        px: CHAT_TURN_LOCK_TTL_MS,
      })
    })

    it('is busy while another turn of the same user holds the key', async () => {
      vi.mocked(redis.set).mockResolvedValueOnce(null)
      expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'busy' })
    })

    // Fail CLOSED: a turn spends model credits, so no lock means no turn.
    it('is unavailable, and reported, when Redis throws', async () => {
      const down = new Error('upstash down')
      vi.mocked(redis.set).mockRejectedValueOnce(down)
      expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'unavailable' })
      expect(reportError).toHaveBeenCalledWith(down)
    })

    it('stores a fresh owner token per turn', async () => {
      await held()
      const first = storedValue()
      await held()
      expect(storedValue()).not.toBe(first)
    })
  })

  describe('release', () => {
    it('deletes the key only while it still holds this turn’s own value', async () => {
      const lock = await held()
      await lock.release()
      expect(redis.eval).toHaveBeenCalledTimes(1)
      const [script, keys, args] = vi.mocked(redis.eval).mock.calls[0]!
      expect(keys).toEqual([KEY])
      expect(args).toEqual([storedValue()])
      // Compare-and-delete in one script, so a lapsed lock re-taken by a newer
      // turn is never deleted by the older one.
      expect(script).toContain("redis.call('get', KEYS[1]) == ARGV[1]")
      expect(script).toContain("redis.call('del', KEYS[1])")
    })

    it('an older turn releases with its own value, never a newer turn’s', async () => {
      const older = await held()
      const olderValue = storedValue()
      await held()
      await older.release()
      expect(vi.mocked(redis.eval).mock.calls[0]![2]).toEqual([olderValue])
    })

    it('never throws: a failed release is reported, and the TTL frees the user', async () => {
      const lock = await held()
      const down = new Error('upstash down')
      vi.mocked(redis.eval).mockRejectedValueOnce(down)
      await expect(lock.release()).resolves.toBeUndefined()
      expect(reportError).toHaveBeenCalledWith(down)
    })
  })

  describe('the in-flight read', () => {
    it('names the conversation of the turn in flight', async () => {
      await held()
      vi.mocked(redis.get).mockResolvedValueOnce(storedValue())
      expect(await getChatTurnInFlight(USER)).toBe(CONVO)
      expect(redis.get).toHaveBeenCalledWith(KEY)
    })

    it('is null when no turn is in flight', async () => {
      vi.mocked(redis.get).mockResolvedValueOnce(null)
      expect(await getChatTurnInFlight(USER)).toBeNull()
    })

    it('is null for a value it did not write', async () => {
      vi.mocked(redis.get).mockResolvedValueOnce(42)
      expect(await getChatTurnInFlight(USER)).toBeNull()
    })

    // Display only: the route still refuses a second turn on its own.
    it('is null, and reported, when Redis throws', async () => {
      const down = new Error('upstash down')
      vi.mocked(redis.get).mockRejectedValueOnce(down)
      expect(await getChatTurnInFlight(USER)).toBeNull()
      expect(reportError).toHaveBeenCalledWith(down)
    })
  })
})
