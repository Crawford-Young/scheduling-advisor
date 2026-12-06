import { beforeEach, describe, expect, it, vi } from 'vitest'

// cybond-specs#16: finishing or skipping the first run stamps
// users.first_run_done_at for the SESSION user, so it never shows again.
// Identity from auth() only, rate-limited (fails open), {data}|{error, code},
// never throws.

const mockWhere = vi.hoisted(() => vi.fn())
const mockSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }) }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
vi.mock('@/db', () => ({ db: { update: mockUpdate } }))
vi.mock('@/db/schema', () => ({
  users: { id: 'users.id', firstRunDoneAt: 'users.firstRunDoneAt' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  isNull: vi.fn((col: unknown) => ({ op: 'isNull', col })),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))

import { auth } from '@/auth'
import { and, eq, isNull } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { users } from '@/db/schema'
import { ratelimit } from '@/lib/redis'
import { reportError } from '@/lib/report-error'
import { completeFirstRun } from '@/server/actions/first-run'

beforeEach(() => {
  vi.clearAllMocks()
  mockWhere.mockResolvedValue(undefined)
  mockSet.mockReturnValue({ where: mockWhere })
  mockUpdate.mockReturnValue({ set: mockSet })
})

describe('module export shape', () => {
  it('every export is a function (use server contract)', async () => {
    const mod = await import('@/server/actions/first-run')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('completeFirstRun', () => {
  it('returns Unauthorized with no session and writes nothing', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await completeFirstRun()).toEqual({ error: 'Unauthorized', code: 'unauthorized' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate-limited, limiting on the session user', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await completeFirstRun()).toEqual({ error: 'Too many requests', code: 'rate_limited' })
    expect(ratelimit.limit).toHaveBeenCalledWith('user-123')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('fails OPEN when the limiter is unreachable: reports it and still saves', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    expect(await completeFirstRun()).toHaveProperty('data')
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('stamps the session user once, never overwriting an earlier stamp', async () => {
    const before = Date.now()
    const result = await completeFirstRun()
    const after = Date.now()

    expect(mockUpdate).toHaveBeenCalledWith(users)
    const set = mockSet.mock.calls[0]![0] as { firstRunDoneAt: Date }
    expect(set.firstRunDoneAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(set.firstRunDoneAt.getTime()).toBeLessThanOrEqual(after)
    expect(Object.keys(set)).toEqual(['firstRunDoneAt'])
    expect(eq).toHaveBeenCalledWith(users.id, 'user-123')
    expect(isNull).toHaveBeenCalledWith(users.firstRunDoneAt)
    expect(and).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ data: { firstRunDoneAt: set.firstRunDoneAt } })
  })

  it('ignores any argument a client sends: identity is the session alone', async () => {
    const call = completeFirstRun as unknown as (input: unknown) => Promise<unknown>
    await call({ userId: 'someone-else' })
    expect(eq).toHaveBeenCalledWith(users.id, 'user-123')
    expect(eq).not.toHaveBeenCalledWith(users.id, 'someone-else')
  })

  it('revalidates nothing: the caller refreshes, so Connect keeps the page until Google', async () => {
    // A revalidation would re-render /calendar without the first run before
    // the connect redirect; the client's router.refresh() does it instead.
    await completeFirstRun()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('reports a failed write and returns an error instead of throwing', async () => {
    mockWhere.mockRejectedValueOnce(new Error('db down'))
    expect(await completeFirstRun()).toEqual({ error: 'Failed to save', code: 'failed' })
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})
