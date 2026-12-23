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
// walks the page FILES: a page is sent away signed out, and to the second step
// while one is still to pass, or it is named here with the reason it is not.

const OPEN: Readonly<Record<string, string>> = {
  '/': 'the public home page; it sends a signed-in visitor on',
  '/login': 'signing in',
  '/login/verify': 'the second step; it shows nothing about the account',
  '/privacy': 'public',
  '/terms': 'public',
}

const APP = path.join(SRC, 'app')
const PAGE = `${path.sep}page.tsx`

/** `/goals/sample/edit` for `src/app/(app)/goals/[goalId]/edit/page.tsx`. */
const pages = allFiles
  .filter((file) => file.startsWith(APP) && file.endsWith(PAGE))
  .map((file) =>
    path
      .relative(APP, path.dirname(file))
      .split(path.sep)
      .filter((segment) => segment !== '' && !segment.startsWith('('))
      .map((segment) => (segment.startsWith('[') ? 'sample' : segment))
      .join('/'),
  )
  .map((page) => `/${page}`)
  .sort()

describe('page auth gate', () => {
  it('opens only the pages named here', () => {
    expect(pages.filter((page) => !matches(page))).toEqual(Object.keys(OPEN).sort())
  })

  it.each(pages.filter((page) => !(page in OPEN)))('%s is refused', async (page) => {
    const callback = `callbackUrl=${encodeURIComponent(page)}`
    for (const [signedIn, target] of [
      [false, `/login?${callback}`],
      ['pending', `/login/verify?${callback}`],
    ] as const) {
      const response = await proxyModule.default(proxyRequest(page, { method: 'GET', signedIn }))
      const location = new URL(response.headers.get('location')!)
      expect(`${location.pathname}${location.search}`).toBe(target)
    }
  })
})
