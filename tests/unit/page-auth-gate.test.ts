import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// See proxy.test.ts: only the session read is replaced.
vi.mock('@/auth', async () => ({
  proxySession: (await import('./support/proxy-harness')).proxySessionOf,
}))

import { compileMatcher, proxyRequest } from './support/proxy-harness'
import { SRC, allFiles } from './support/source-scan'

const proxyModule = await import('@/proxy')
const matches = compileMatcher(proxyModule.config.matcher)

// The page half of the gate (api-auth-gate.test.ts is the API half). This file
// walks the page FILES, and every route handler outside `/api`: a page is sent away signed out, and to the second step
// while one is still to pass, or it is named here with the reason it is not.

const OPEN: Readonly<Record<string, string>> = {
  '/': 'the public home page; it sends a signed-in visitor on',
  '/login': 'signing in',
  '/login/cancel-reset': 'the emailed link says whose reset it is; it shows nothing',
  '/login/code': 'typing an emailed code; it shows only the address this browser asked with',
  '/login/reset': 'losing the second step; only a session that still owes it gets past',
  '/login/setup': 'setting one up again; only a session told to gets past',
  '/login/verify': 'the second step; it shows nothing about the account',
  '/privacy': 'public',
  '/terms': 'public',
}

/** Route handlers outside `/api`, which the API gate does not walk. */
const OPEN_ROUTES: Readonly<Record<string, string>> = {
  '/.well-known/oauth-authorization-server': 'public OAuth discovery, the same for everyone',
  '/.well-known/oauth-protected-resource': 'public OAuth discovery, the same for everyone',
  '/.well-known/oauth-protected-resource/api/mcp': 'the same, where MCP clients look first',
  '/oauth/authorize': 'calls auth() itself, to come back here after signing in',
}

const APP = path.join(SRC, 'app')

/** `/goals/sample/edit` for `src/app/(app)/goals/[goalId]/edit/page.tsx`. */
function addressesOf(name: RegExp): string[] {
  return allFiles
    .filter((file) => file.startsWith(APP) && name.test(path.basename(file)))
    .map((file) =>
      path
        .relative(APP, path.dirname(file))
        .split(path.sep)
        .filter((segment) => segment !== '' && !segment.startsWith('('))
        .map((segment) => (segment.startsWith('[') ? 'sample' : segment))
        .join('/'),
    )
    .map((address) => `/${address}`)
    .sort()
}

const pages = addressesOf(/^page\.[jt]sx?$/)
const routes = addressesOf(/^route\.[jt]sx?$/).filter((address) => !address.startsWith('/api/'))

describe('page auth gate', () => {
  it('opens only the pages named here', () => {
    expect(pages.filter((page) => !matches(page))).toEqual(Object.keys(OPEN).sort())
  })

  it('opens only the route handlers named here', () => {
    expect(routes.filter((route) => !matches(route))).toEqual(Object.keys(OPEN_ROUTES).sort())
  })

  it.each([...pages, ...routes].filter((page) => !(page in OPEN || page in OPEN_ROUTES)))(
    '%s is refused',
    async (page) => {
      const callback = `callbackUrl=${encodeURIComponent(page)}`
      for (const [signedIn, target] of [
        [false, `/login?${callback}`],
        ['pending', `/login/verify?${callback}`],
      ] as const) {
        const response = await proxyModule.default(proxyRequest(page, { method: 'GET', signedIn }))
        const location = new URL(response.headers.get('location')!)
        expect(`${location.pathname}${location.search}`).toBe(target)
      }
    },
  )
})
