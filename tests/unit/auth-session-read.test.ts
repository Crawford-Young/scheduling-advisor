import { beforeEach, describe, expect, it, vi } from 'vitest'

// `auth()` with no arguments reads the session once per server render
// (src/auth.ts). Vitest resolves React's client build, where `cache` only
// passes through, so `react` is swapped here for React's own react-server
// build: the same `cache` as the copy Next bundles for its server layers
// (`next/dist/compiled/react`). That build memoises through a
// dispatcher the RSC renderer installs; the stand-in below plays its part, one
// Map per server render and, outside a render, a new Map on every call. That has
// the effect Next gives a server action or a route handler: nothing is kept.

type CacheRoots = Map<unknown, unknown>

const { mocks, scope } = vi.hoisted(() => ({
  mocks: { auth: vi.fn() },
  scope: { render: null as Map<unknown, unknown> | null },
}))

vi.mock('react', async () => {
  const { createRequire } = await import('node:module')
  const path = await import('node:path')
  const load = createRequire(path.resolve(process.cwd(), 'package.json'))
  const server = load(
    path.resolve(process.cwd(), 'node_modules/react/cjs/react.react-server.development.js'),
  )
  server.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.A = {
    getCacheForType(createRoot: () => unknown): unknown {
      const roots: CacheRoots = scope.render ?? new Map()
      if (!roots.has(createRoot)) roots.set(createRoot, createRoot())
      return roots.get(createRoot)
    },
  }
  return { ...server, default: server }
})
vi.mock('next-auth', () => ({
  default: () => ({ auth: mocks.auth, handlers: {}, signIn: vi.fn(), signOut: vi.fn() }),
}))
vi.mock('next-auth/providers/google', () => ({ default: () => ({ id: 'google' }) }))
vi.mock('@auth/drizzle-adapter', () => ({ DrizzleAdapter: () => ({ linkAccount: vi.fn() }) }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/env', () => ({
  env: { AUTH_GOOGLE_ID: 'id', AUTH_GOOGLE_SECRET: 'secret', COMPED_EMAILS: '' },
}))
vi.mock('@/lib/google-account-sync', () => ({
  encryptAccountTokenFields: vi.fn(),
  syncGoogleAccount: vi.fn(),
}))
vi.mock('@/server/default-username', () => ({ assignDefaultUsername: vi.fn() }))
vi.mock('@/server/comped-accounts', () => ({
  grantCompIfListed: vi.fn(),
  parseCompedEmails: () => null,
}))
vi.mock('@/server/promotions', () => ({
  grantSignupPromotions: vi.fn(),
  healPromotionGrants: vi.fn(),
}))

const { auth } = await import('@/auth')

type AnyAuth = (...args: unknown[]) => unknown
const call = auth as unknown as AnyAuth

const MAYA = { user: { id: 'user-maya' }, expires: '2030-01-01T00:00:00.000Z' }
const NOOR = { user: { id: 'user-noor' }, expires: '2030-01-01T00:00:00.000Z' }

/** Runs `body` as one server render: every call inside shares one React cache. */
async function inRender<T>(body: () => Promise<T>): Promise<T> {
  scope.render = new Map()
  try {
    return await body()
  } finally {
    scope.render = null
  }
}

/** Two reads at once and a later one, as a layout, a page and a query make them. */
async function readThrice(): Promise<unknown[]> {
  const [first, second] = await Promise.all([call(), call()])
  return [first, second, await call()]
}

describe('auth() with no arguments', () => {
  beforeEach(() => {
    mocks.auth.mockReset()
    scope.render = null
  })

  it('reads the session once in a server render, however often it is called', async () => {
    mocks.auth.mockResolvedValue(MAYA)

    const sessions = await inRender(readThrice)

    expect(sessions).toEqual([MAYA, MAYA, MAYA])
    expect(mocks.auth).toHaveBeenCalledTimes(1)
    // Auth.js tells its forms apart by argument count: even one `undefined`
    // would not be the server-component read.
    expect(mocks.auth.mock.calls[0]).toHaveLength(0)
  })

  it('never shares a read between renders, so never between requests or users', async () => {
    mocks.auth.mockResolvedValueOnce(MAYA).mockResolvedValueOnce(NOOR)

    await expect(inRender(readThrice)).resolves.toEqual([MAYA, MAYA, MAYA])
    await expect(inRender(readThrice)).resolves.toEqual([NOOR, NOOR, NOOR])

    expect(mocks.auth).toHaveBeenCalledTimes(2)
  })

  it('reads afresh on every call outside a render: server actions and route handlers', async () => {
    mocks.auth.mockResolvedValueOnce(MAYA).mockResolvedValueOnce(null)

    await expect(call()).resolves.toEqual(MAYA)
    await expect(call()).resolves.toBeNull()

    expect(mocks.auth).toHaveBeenCalledTimes(2)
  })

  it('reads afresh in the render that follows an action that signed the person out', async () => {
    mocks.auth.mockResolvedValueOnce(MAYA).mockResolvedValue(null)

    await expect(call()).resolves.toEqual(MAYA)
    await expect(inRender(readThrice)).resolves.toEqual([null, null, null])

    expect(mocks.auth).toHaveBeenCalledTimes(2)
  })

  it('shares a rejected read within its render only; the next one reads again', async () => {
    const failure = new Error('database unavailable')
    mocks.auth.mockRejectedValueOnce(failure).mockResolvedValue(MAYA)

    await inRender(async () => {
      const results = await Promise.allSettled([call(), call()])
      expect(results).toEqual([
        { status: 'rejected', reason: failure },
        { status: 'rejected', reason: failure },
      ])
      await expect(call()).rejects.toBe(failure)
    })
    expect(mocks.auth).toHaveBeenCalledTimes(1)

    await expect(inRender(() => Promise.resolve(call()))).resolves.toEqual(MAYA)
    expect(mocks.auth).toHaveBeenCalledTimes(2)
  })
})

// Every form with arguments is Auth.js's own call, untouched: the proxy's
// `auth(handler)` and the `(req, res)` readers must never be memoised.
describe('auth() with arguments', () => {
  beforeEach(() => {
    mocks.auth.mockReset()
    scope.render = null
  })

  const handler = (): null => null
  const request = { headers: {} }
  const response = { appendHeader: vi.fn() }

  it.each<[string, unknown[]]>([
    ['auth(handler), as src/proxy.ts calls it', [handler]],
    ['auth(req, res)', [request, response]],
    ['auth(context)', [{ req: request, res: response }]],
  ])('%s goes straight to Auth.js on every call, even inside a render', async (_form, args) => {
    const first = { call: 1 }
    const second = { call: 2 }
    mocks.auth.mockReturnValueOnce(first).mockReturnValueOnce(second)

    await inRender(async () => {
      // Returned as is: `auth(handler)` must hand back the wrapped function
      // itself, not a promise of it.
      expect(call(...args)).toBe(first)
      expect(call(...args)).toBe(second)
    })

    expect(mocks.auth.mock.calls).toEqual([args, args])
  })
})
