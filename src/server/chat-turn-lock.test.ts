import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/redis', () => ({
  redis: { set: vi.fn(), eval: vi.fn(), get: vi.fn(), del: vi.fn() },
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))

import { redis } from '@/lib/redis'
import { logger } from '@/lib/logger'
import {
  CHAT_ROUTE_MAX_DURATION_S,
  CHAT_TURN_LOCK_TTL_MS,
  REPLY_PENDING_WINDOW_MS,
} from '@/lib/chat/reply-pending'
import {
  acquireChatTurnLock,
  clearChatTurnLock,
  getChatTurnInFlight,
  type ChatTurnLock,
} from './chat-turn-lock'

const USER = 'user-1'
const CONVO = '6f1c2a9e-3b7d-4e21-9c5a-1d2e3f4a5b6c'
const KEY = `chat-turn:${USER}`
const MS_PER_SECOND = 1000

// An Upstash error can carry the command it failed on; only its class name is logged.
function upstashDown(): Error {
  const error = new Error(`command failed: SET ${KEY} ${CONVO}`)
  error.name = 'UpstashError'
  return error
}

function expectLoggedNameOnly(message: string): void {
  expect(logger.error).toHaveBeenCalledExactlyOnceWith({ errorName: 'UpstashError' }, message)
}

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

  // Off Vercel nothing kills a turn at maxDuration, so the TTL is the only
  // bound; on Vercel a lock must never lapse while its turn can still run.
  it('outlives the chat route’s maxDuration (the route test pins it to this constant)', () => {
    expect(CHAT_TURN_LOCK_TTL_MS).toBeGreaterThan(CHAT_ROUTE_MAX_DURATION_S * MS_PER_SECOND)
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
    it('is unavailable, and logged by name only, when Redis throws', async () => {
      vi.mocked(redis.set).mockRejectedValueOnce(upstashDown())
      expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'unavailable' })
      expectLoggedNameOnly('chat turn lock: acquire failed')
    })

    // #898: the Upstash client retries a request whose answer was lost. When
    // the first SET landed, the retry finds the key set and answers null; the
    // key then holds this turn's own value, so the lock is this turn's.
    describe('a SET that answers null (#898)', () => {
      it('holds the lock when the key holds this turn’s own value', async () => {
        vi.mocked(redis.set).mockResolvedValueOnce(null)
        vi.mocked(redis.get).mockImplementationOnce(async () => storedValue())
        const lock = await acquireChatTurnLock(USER, CONVO)
        expect(lock.status).toBe('held')
        expect(redis.get).toHaveBeenCalledWith(KEY)
        if (lock.status !== 'held') return
        await lock.release()
        expect(vi.mocked(redis.eval).mock.calls[0]![2]).toEqual([storedValue()])
      })

      it('is busy when the key holds another turn’s value', async () => {
        vi.mocked(redis.set).mockResolvedValueOnce(null)
        vi.mocked(redis.get).mockResolvedValueOnce(`${CONVO}:another-turn`)
        expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'busy' })
      })

      it('is busy when the key has gone by the time it is read', async () => {
        vi.mocked(redis.set).mockResolvedValueOnce(null)
        vi.mocked(redis.get).mockResolvedValueOnce(null)
        expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'busy' })
      })

      // Fail CLOSED, as a SET that throws does.
      it('is unavailable, and logged by name only, when the read throws', async () => {
        vi.mocked(redis.set).mockResolvedValueOnce(null)
        vi.mocked(redis.get).mockRejectedValueOnce(upstashDown())
        expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'unavailable' })
        expectLoggedNameOnly('chat turn lock: acquire failed')
      })
    })

    // #898: a SET that failed may still have landed, so an unavailable acquire
    // frees the key if it holds this turn's own value; the next try then
    // meets no lock rather than a 409 until the TTL. Still fail closed.
    describe('an acquire that fails (#898)', () => {
      function expectReleasedOwnValue(): void {
        expect(redis.eval).toHaveBeenCalledTimes(1)
        const [script, keys, args] = vi.mocked(redis.eval).mock.calls[0]!
        expect(script).toContain("redis.call('get', KEYS[1]) == ARGV[1]")
        expect(keys).toEqual([KEY])
        expect(args).toEqual([storedValue()])
      }

      it('frees a SET that landed before it threw, and is unavailable', async () => {
        vi.mocked(redis.set).mockRejectedValueOnce(upstashDown())
        expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'unavailable' })
        expectReleasedOwnValue()
      })

      it('frees a SET whose read-back threw, and is unavailable', async () => {
        vi.mocked(redis.set).mockResolvedValueOnce(null)
        vi.mocked(redis.get).mockRejectedValueOnce(upstashDown())
        expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'unavailable' })
        expectReleasedOwnValue()
      })

      it('is unavailable when the free fails too, both logged by name only', async () => {
        vi.mocked(redis.set).mockRejectedValueOnce(upstashDown())
        vi.mocked(redis.eval).mockRejectedValueOnce(upstashDown())
        expect(await acquireChatTurnLock(USER, CONVO)).toEqual({ status: 'unavailable' })
        expect(vi.mocked(logger.error).mock.calls).toEqual([
          [{ errorName: 'UpstashError' }, 'chat turn lock: acquire failed'],
          [{ errorName: 'UpstashError' }, 'chat turn lock: release failed'],
        ])
      })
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

    it('never throws: a failed release is logged by name, and the TTL frees the user', async () => {
      const lock = await held()
      vi.mocked(redis.eval).mockRejectedValueOnce(upstashDown())
      await expect(lock.release()).resolves.toBeUndefined()
      expectLoggedNameOnly('chat turn lock: release failed')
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
    it('is null, and logged by name only, when Redis throws', async () => {
      vi.mocked(redis.get).mockRejectedValueOnce(upstashDown())
      expect(await getChatTurnInFlight(USER)).toBeNull()
      expectLoggedNameOnly('chat turn lock: read failed')
    })
  })

  describe('clearing it for an account that is gone', () => {
    it('drops the key whatever turn holds it', async () => {
      await clearChatTurnLock(USER)
      expect(redis.del).toHaveBeenCalledExactlyOnceWith(KEY)
    })

    it('never throws, and logs by name only, when Redis throws', async () => {
      vi.mocked(redis.del).mockRejectedValueOnce(upstashDown())
      await expect(clearChatTurnLock(USER)).resolves.toBeUndefined()
      expectLoggedNameOnly('chat turn lock: clear failed')
    })
  })
})
