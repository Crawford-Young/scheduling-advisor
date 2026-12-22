import { beforeEach, describe, expect, it, vi } from 'vitest'

// src/auth.ts's auth() is wrapped in React cache(), so the layout's read and
// every server component in one render shares one session lookup. Outside a
// render cache() passes through, so the Map here stands in for one render's
// cache; newRender() swaps in an empty one, as React does for the next request.

const nextAuth = vi.hoisted(() => ({
  auth: vi.fn(),
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}))

const render = vi.hoisted(() => ({ cache: new Map<() => unknown, unknown>() }))

function newRender(): void {
  render.cache = new Map()
}

vi.mock('react', () => ({
  cache:
    <T>(fn: () => T): (() => T) =>
    () => {
      if (!render.cache.has(fn)) render.cache.set(fn, fn())
      return render.cache.get(fn) as T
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
  newRender()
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

  it('reads the session again in the next render', async () => {
    const first = { user: { id: 'user-1' } }
    const second = { user: { id: 'user-2' } }
    nextAuth.auth.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const { auth } = await import('@/auth')

    await expect(auth()).resolves.toBe(first)
    newRender()
    await expect(auth()).resolves.toBe(second)
    expect(nextAuth.auth).toHaveBeenCalledTimes(2)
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
