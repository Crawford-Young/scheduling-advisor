import { beforeEach, describe, expect, it, vi } from 'vitest'

// src/auth.ts's auth() is wrapped in React cache(), so the layout's read and
// MemberAd's share one session lookup per server render. Outside a render
// cache() passes through, so the memo here stands in for one render's cache.

const nextAuth = vi.hoisted(() => ({
  auth: vi.fn(),
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}))

vi.mock('react', () => ({
  cache: <T>(fn: () => T): (() => T) => {
    let memo: { readonly value: T } | undefined
    return () => (memo ??= { value: fn() }).value
  },
}))
vi.mock('next-auth', () => ({ default: () => nextAuth }))
vi.mock('next-auth/providers/google', () => ({ default: () => ({}) }))
vi.mock('@auth/drizzle-adapter', () => ({ DrizzleAdapter: () => ({}) }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/env', () => ({ env: {} }))

beforeEach(() => {
  vi.resetModules()
  nextAuth.auth.mockReset()
})

describe('auth', () => {
  it('reads the session once for two calls in one render', async () => {
    const session = { user: { id: 'user-1' } }
    nextAuth.auth.mockResolvedValue(session)
    const { auth } = await import('@/auth')

    await expect(auth()).resolves.toBe(session)
    await expect(auth()).resolves.toBe(session)
    expect(nextAuth.auth).toHaveBeenCalledTimes(1)
  })

  it('passes a call with arguments straight to Auth.js every time', async () => {
    const wrapped = vi.fn()
    nextAuth.auth.mockReturnValue(wrapped)
    const { auth } = await import('@/auth')
    const handler = vi.fn()
    const passThrough = auth as unknown as (arg: unknown) => unknown

    expect(passThrough(handler)).toBe(wrapped)
    expect(passThrough(handler)).toBe(wrapped)
    expect(nextAuth.auth).toHaveBeenCalledTimes(2)
    expect(nextAuth.auth).toHaveBeenCalledWith(handler)
  })

  it('keeps the other Auth.js exports', async () => {
    const mod = await import('@/auth')

    expect(mod.handlers).toBe(nextAuth.handlers)
    expect(mod.signIn).toBe(nextAuth.signIn)
    expect(mod.signOut).toBe(nextAuth.signOut)
  })
})
