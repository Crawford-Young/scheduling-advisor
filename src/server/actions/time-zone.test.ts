import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

const mockReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({ db: { update: mockUpdate } }))

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { revalidatePath } from 'next/cache'
import { users } from '@/db/schema'
import { captureTimeZone, setTimeZone } from './time-zone'

const USER = 'user-1'
const dialect = new PgDialect()

/** The WHERE the update ran with, as SQL text and its bound values. */
function whereSql(): { readonly sql: string; readonly params: readonly unknown[] } {
  const where = mockUpdateWhere.mock.calls[0]![0] as SQL
  return dialect.sqlToQuery(where)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  mockReturning.mockResolvedValue([{ timezone: 'America/New_York' }])
  mockUpdateWhere.mockReturnValue({ returning: mockReturning })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
})

describe('module export shape', () => {
  it("every export is an async function that takes one input and no user id ('use server')", async () => {
    const mod = await import('./time-zone')
    expect(Object.keys(mod).sort()).toEqual(['captureTimeZone', 'setTimeZone'])
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
      expect((value as (...args: unknown[]) => unknown).length, name).toBe(1)
    }
  })
})

describe.each([
  ['captureTimeZone', captureTimeZone],
  ['setTimeZone', setTimeZone],
] as const)('%s', (_name, action) => {
  it('refuses a signed-out caller and writes nothing', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await action({ timeZone: 'America/New_York' })).toEqual({ error: 'Unauthorized' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses a caller over the limit and writes nothing', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await action({ timeZone: 'America/New_York' })).toEqual({ error: 'Too many requests' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('fails open when the limiter is unreachable', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await action({ timeZone: 'America/New_York' })).toHaveProperty('data')
    expect(mockUpdate).toHaveBeenCalledWith(users)
  })

  it.each(['Mars/Phobos', '+02:00', '', 42, null])(
    'refuses the unknown zone %j and writes nothing',
    async (timeZone) => {
      expect(await action({ timeZone })).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    },
  )

  it("refuses a user id: only the session's own row is ever written", async () => {
    expect(await action({ timeZone: 'America/New_York', userId: 'someone-else' })).toHaveProperty(
      'error',
    )
    expect(mockUpdate).not.toHaveBeenCalled()

    await action({ timeZone: 'America/New_York' })
    expect(whereSql().params).toContain(USER)
    expect(whereSql().params).not.toContain('someone-else')
  })

  it('stores the canonical spelling of the zone', async () => {
    await action({ timeZone: 'Asia/Calcutta' })
    expect(mockUpdateSet).toHaveBeenCalledExactlyOnceWith({ timezone: 'Asia/Kolkata' })
  })
})

describe('captureTimeZone', () => {
  it('writes only while the stored zone is still the default UTC', async () => {
    expect(await captureTimeZone({ timeZone: 'America/New_York' })).toEqual({
      data: { written: true },
    })
    const { sql, params } = whereSql()
    expect(sql).toBe('("users"."id" = $1 and "users"."timezone" = $2)')
    expect(params).toEqual([USER, 'UTC'])
  })

  // When /settings is the first signed-in page, the capture writes after that
  // page has read the stored zone; revalidating re-renders it with the capture.
  it('re-renders /settings once it has written, so Settings shows the captured zone', async () => {
    await captureTimeZone({ timeZone: 'America/New_York' })
    expect(revalidatePath).toHaveBeenCalledExactlyOnceWith('/settings')
  })

  it('leaves a zone the person already has: the guarded update matches no row', async () => {
    mockReturning.mockResolvedValueOnce([])
    expect(await captureTimeZone({ timeZone: 'America/New_York' })).toEqual({
      data: { written: false },
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('never writes the default itself', async () => {
    expect(await captureTimeZone({ timeZone: 'Etc/UTC' })).toEqual({ data: { written: false } })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('setTimeZone', () => {
  it("writes any valid zone over the stored one, on the session user's row", async () => {
    mockReturning.mockResolvedValueOnce([{ timezone: 'Europe/Paris' }])
    expect(await setTimeZone({ timeZone: 'Europe/Paris' })).toEqual({
      data: { timeZone: 'Europe/Paris' },
    })
    const { sql, params } = whereSql()
    expect(sql).toBe('"users"."id" = $1')
    expect(params).toEqual([USER])
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
  })

  it.each(['UTC', 'Etc/UTC', 'GMT'])(
    "stores a picked UTC (%s) as 'Etc/UTC', never the unset default 'UTC'",
    async (timeZone) => {
      mockReturning.mockResolvedValueOnce([{ timezone: 'Etc/UTC' }])
      expect(await setTimeZone({ timeZone })).toEqual({ data: { timeZone: 'Etc/UTC' } })
      expect(mockUpdateSet).toHaveBeenCalledExactlyOnceWith({ timezone: 'Etc/UTC' })
    },
  )

  it('keeps a chosen UTC from the capture: its guard only matches the unset default', async () => {
    await setTimeZone({ timeZone: 'UTC' })
    const [{ timezone: stored }] = mockUpdateSet.mock.calls[0]! as [{ timezone: string }]
    mockReturning.mockResolvedValueOnce([])
    await captureTimeZone({ timeZone: 'America/New_York' })
    const capture = dialect.sqlToQuery(mockUpdateWhere.mock.calls[1]![0] as SQL)
    const guard = capture.params[1]
    expect(guard).toBe('UTC')
    expect(stored).not.toBe(guard)
  })

  it('answers an error when the user row is gone', async () => {
    mockReturning.mockResolvedValueOnce([])
    expect(await setTimeZone({ timeZone: 'Europe/Paris' })).toEqual({ error: 'Not found' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
