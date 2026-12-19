// @vitest-environment node
import { afterAll, describe, expect, it, vi } from 'vitest'

// Same stub as proxy.test.ts: `@/auth` becomes a pass-through so the default
// export is the real handler.
vi.mock('@/auth', () => ({ auth: (handler: unknown) => handler }))

import { PROXY_TEST_ORIGIN, type ProxyHandler } from './support/proxy-harness'

// What a client actually receives is what Next's adapter serves, not what the
// proxy returns: the adapter turns a same-host absolute Location into a bare
// path (and throws on a bare path from the handler). Pinning the served header
// closes #467 on the wire.
// Next reads `globalThis.AsyncLocalStorage` when the adapter module loads, so it
// is set first and put back in afterAll.
// `vi.hoisted` runs before the static imports below, which load Next already.
const { globals, hadStorage, previousStorage } = await vi.hoisted(async () => {
  const { AsyncLocalStorage: Storage } = await import('node:async_hooks')
  const target = globalThis as { AsyncLocalStorage?: unknown }
  const state = {
    globals: target,
    hadStorage: 'AsyncLocalStorage' in target,
    previousStorage: target.AsyncLocalStorage,
  }
  target.AsyncLocalStorage = Storage
  return state
})

const proxy = (await import('@/proxy')).default as unknown as ProxyHandler
const { adapter } = (await import('next/dist/server/web/adapter')) as unknown as {
  adapter(options: {
    handler: (request: unknown) => Promise<Response>
    page: string
    request: {
      url: string
      method: string
      headers: Record<string, string>
      nextConfig: object
    }
  }): Promise<{ response: Response }>
}

const HOST = new URL(PROXY_TEST_ORIGIN).host
const HTTP_TEMPORARY_REDIRECT = 307

function serve(handler: (request: never) => Response | Promise<Response>, path: string) {
  return adapter({
    handler: async (request) => handler(request as never),
    page: '/proxy',
    request: {
      url: `${PROXY_TEST_ORIGIN}${path}`,
      method: 'GET',
      headers: { host: HOST },
      nextConfig: {},
    },
  })
}

describe('the proxy through the real Next adapter', () => {
  afterAll(() => {
    if (hadStorage) globals.AsyncLocalStorage = previousStorage
    else delete globals.AsyncLocalStorage
  })

  it('serves a signed-out page request a bare-path login Location', async () => {
    const { response } = await serve(
      // The adapter wraps the request itself; the handler reads `auth` off it.
      (request) => proxy(Object.assign(request as object, { auth: null }) as never),
      '/calendar',
    )
    expect(response.status).toBe(HTTP_TEMPORARY_REDIRECT)
    expect(response.headers.get('location')).toBe('/login?callbackUrl=%2Fcalendar')
  })

  it('throws on a bare-path Location from a handler, so the proxy must keep an absolute one', async () => {
    const bare = () =>
      new Response(null, { status: HTTP_TEMPORARY_REDIRECT, headers: { Location: '/login' } })
    await expect(serve(bare, '/calendar')).rejects.toThrow(/invalid url/i)
  })
})
