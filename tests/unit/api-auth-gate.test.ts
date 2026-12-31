import { readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// See proxy.test.ts: the next-auth chain fails under vitest, so the wrapper is
// stubbed to a pass-through and the default export is the handler itself.
vi.mock('@/auth', () => ({ auth: (handler: unknown) => handler }))

import {
  compileMatcher,
  passedThrough,
  proxyRequest,
  type ProxyHandler,
} from './support/proxy-harness'
import { SRC } from './support/source-scan'

const proxyModule = await import('@/proxy')
const proxy = proxyModule.default as unknown as ProxyHandler
const matches = compileMatcher(proxyModule.config.matcher)

// The API gate (#461). `src/proxy.ts` stands in front of every route handler
// under `src/app/api`: a signed-out request gets 401 JSON there and reaches no
// handler. This file walks the route FILES, so a new route is checked the day
// it is added: it is either refused signed out, or it is named in `EXEMPT`
// with the reason it may be reached without a session. Access is never
// loosened by accident, only by adding a line here that a reviewer reads.

type ExemptVia =
  /** `config.matcher` does not route it to the proxy at all. */
  | 'matcher'
  /** The matcher routes it to the proxy, whose handler lets it through. */
  | 'handler'

interface Exemption {
  readonly via: ExemptVia
  readonly reason: string
}

/** Every API route a signed-out request may reach, keyed by its route file's path. */
const EXEMPT: Readonly<Record<string, Exemption>> = {
  '/api/auth/[...nextauth]': {
    via: 'handler',
    reason: "Auth.js's own endpoints: sign-in, its callback and the session read start signed out",
  },
  '/api/health': {
    via: 'handler',
    reason: 'uptime probe with no session; answers a constant and reads nothing',
  },
  '/api/stripe/webhook': {
    via: 'handler',
    reason: 'called by Stripe, not a browser; the route verifies the Stripe signature itself',
  },
  '/api/client-errors': {
    via: 'matcher',
    reason: 'public browser-error sink: signed-out pages post to it; it is write-only',
  },
  '/api/mcp': {
    via: 'matcher',
    reason: 'machine clients with no session; the route checks the OAuth bearer and challenges',
  },
  '/api/site-blocking': {
    via: 'matcher',
    reason: 'the browser extension has no session; the route checks its OAuth bearer itself',
  },
  '/api/oauth/register': {
    via: 'matcher',
    reason: 'OAuth dynamic client registration: a machine client with no session',
  },
  '/api/oauth/revoke': {
    via: 'matcher',
    reason: 'OAuth revocation: a machine client, authenticated by the token it presents',
  },
  '/api/oauth/token': {
    via: 'matcher',
    reason: 'OAuth token endpoint: a machine client, authenticated by its code or refresh token',
  },
  '/api/cron/cleanup-conversations': {
    via: 'matcher',
    reason: 'Vercel Cron has no session; the route checks the CRON_SECRET bearer itself',
  },
  '/api/cron/oauth-sweep': {
    via: 'matcher',
    reason: 'Vercel Cron has no session; the route checks the CRON_SECRET bearer itself',
  },
  '/api/cron/send-reminders': {
    via: 'matcher',
    reason: 'A scheduler has no session; the route checks the CRON_SECRET bearer itself',
  },
  '/api/v1/chats': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/chats/[chatId]': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/events': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/chats/[chatId]/messages': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/chats/[chatId]/cards/decline': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/chats/[chatId]/cards/confirm': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/events/[eventId]': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/events/[eventId]/check-in': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/events/[eventId]/series-delete-preview': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/friends': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/friends/[friendshipId]': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/friends/[friendshipId]/accept': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/friends/[friendshipId]/decline': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/friends/[friendshipId]/week': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/habits': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/profile': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
  '/api/v1/schedule': {
    via: 'matcher',
    reason: 'the phone app has no session; the route checks its OAuth bearer and answers 401',
  },
}

const API_DIR = path.join(SRC, 'app', 'api')
const ROUTE_FILE = /^route\.(?:[cm]?[jt]s|[jt]sx)$/
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const

/** `/api/auth/[...nextauth]` for `src/app/api/auth/[...nextauth]/route.ts`. */
function apiRoutes(): string[] {
  return readdirSync(API_DIR, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && ROUTE_FILE.test(entry.name))
    .map((entry) => {
      const segments = path.relative(API_DIR, entry.parentPath).split(path.sep)
      // A route group `(name)` and a parallel slot `@name` add no URL segment.
      const visible = segments.filter((segment) => segment !== '' && !/^\(.*\)$|^@/.test(segment))
      return ['/api', ...visible].join('/')
    })
    .sort()
}

/** Request paths for the Auth.js catch-all: the actions a signed-out browser really calls. */
const AUTH_ACTIONS = ['session', 'csrf', 'providers', 'signin/google', 'callback/google', 'signout']

/**
 * A dynamic segment can take an exempt name, so its samples include every
 * exemption's spelling: a future `/api/[x]` is then reached as `/api/mcp` or
 * `/api/client-errors` (or a future `/api/oauth/[x]` as `/api/oauth/token`) and
 * reported, rather than only as a harmless sample.
 */
const SEGMENT_SAMPLES = [
  'sample',
  '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
  'mcp',
  'v1',
  'site-blocking',
  'client-errors',
  'health',
  'auth-x',
  'token',
  'revoke',
  'register',
]
const CATCH_ALL_SAMPLES = [
  ...SEGMENT_SAMPLES,
  'sample/deeper',
  'oauth/token',
  'v1/profile',
  'oauth/revoke',
  'oauth/register',
  'cron/x',
  'auth/x',
]

/** Real request paths for a route: each dynamic segment gets sample values. */
function samplePaths(route: string): string[] {
  let paths = ['']
  for (const segment of route.split('/').filter((part) => part !== '')) {
    let values: readonly string[]
    if (segment === '[...nextauth]') values = AUTH_ACTIONS
    else if (/^\[\[\.\.\..+\]\]$/.test(segment)) values = ['', ...CATCH_ALL_SAMPLES]
    else if (/^\[\.\.\..+\]$/.test(segment)) values = CATCH_ALL_SAMPLES
    else if (/^\[.+\]$/.test(segment)) values = SEGMENT_SAMPLES
    else values = [segment]
    paths = paths.flatMap((prefix) =>
      values.map((value) => (value === '' ? prefix : `${prefix}/${value}`)),
    )
  }
  return paths
}

type Outcome =
  /** The matcher never routed it to the proxy: the route handler runs. */
  | 'unmatched'
  /** The proxy let it on: the route handler runs. */
  | 'passed'
  /** 401 JSON, no-store, no redirect: the route handler never runs. */
  | 'refused'
  /** Anything else, which is neither the gate's answer nor a pass. */
  | 'other'

async function signedOutOutcome(pathname: string, method: string): Promise<Outcome> {
  if (!matches(pathname)) return 'unmatched'
  const response = await proxy(proxyRequest(pathname, { method }))
  if (passedThrough(response)) return 'passed'
  const refused =
    response.status === 401 &&
    response.headers.get('cache-control') === 'no-store' &&
    response.headers.get('location') === null &&
    (response.headers.get('content-type') ?? '').includes('application/json') &&
    (await response.text()) === '{"error":"Unauthorized"}'
  return refused ? 'refused' : 'other'
}

const OUTCOME_OF: Readonly<Record<ExemptVia, Outcome>> = { matcher: 'unmatched', handler: 'passed' }

/**
 * What is wrong with how the gate treats `route`, or an empty list. A route
 * off the exemption list must be refused for every path and method; a route on
 * it must be reachable the way its entry says, so the list stays true.
 */
async function gateProblems(route: string): Promise<string[]> {
  const exemption = EXEMPT[route]
  const expected: Outcome = exemption === undefined ? 'refused' : OUTCOME_OF[exemption.via]
  const problems: string[] = []
  for (const pathname of samplePaths(route)) {
    for (const method of METHODS) {
      const outcome = await signedOutOutcome(pathname, method)
      if (outcome !== expected) {
        problems.push(`${method} ${pathname}: expected ${expected}, got ${outcome}`)
      }
    }
  }
  return problems
}

const ROUTES = apiRoutes()

describe('API auth gate', () => {
  // A walk that found nothing would pass every case below.
  it('finds the route files', () => {
    expect(ROUTES).toContain('/api/chat')
    expect(ROUTES).toContain('/api/auth/[...nextauth]')
    expect(ROUTES.length).toBeGreaterThanOrEqual(Object.keys(EXEMPT).length)
  })

  it.each(ROUTES)('%s is refused signed out, or is exempt as listed', async (route) => {
    expect(await gateProblems(route)).toEqual([])
  })

  it('refuses at least the session-bound routes', () => {
    const guarded = ROUTES.filter((route) => EXEMPT[route] === undefined)
    expect(guarded).toEqual(
      expect.arrayContaining([
        '/api/calendar/events',
        '/api/chat',
        '/api/feedback',
        '/api/stripe/checkout',
        '/api/stripe/portal',
      ]),
    )
  })

  it('lists no exemption for a route file that is gone', () => {
    expect(Object.keys(EXEMPT).filter((route) => !ROUTES.includes(route))).toEqual([])
  })

  it('gives every exemption a reason', () => {
    for (const { reason } of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(20)
  })

  // The check that guards tomorrow's route: one that slips past the gate
  // (under an exempt prefix) and is not on the list is reported, so the
  // per-route case above fails for it.
  it.each(['/api/cron/new-job', '/api/[slug]', '/api/[...rest]', '/api/[[...rest]]'])(
    'reports the unlisted route %s, which a signed-out request would reach',
    async (route) => {
      expect(EXEMPT[route]).toBeUndefined()
      const problems = await gateProblems(route)
      expect(problems.length).toBeGreaterThan(0)
      expect(problems.every((problem) => problem.includes('expected refused'))).toBe(true)
    },
  )

  // A lookalike of a pass-through (`/api/auth-extras` beside `/api/auth`) is
  // its own route, so the proxy refuses it (#466). So is a new route under
  // /api/oauth/: only the token, revoke and register endpoints escape (#347).
  it.each([
    '/api/oauth/new-endpoint',
    '/api/oauth/token/[id]',
    '/api/new-thing',
    '/api/new-thing/[id]',
    '/api/stripe/new',
    '/api/healthz',
    '/api/auth-extras',
    '/api/auth-extras/[id]',
    '/api/authz',
  ])('passes the unlisted route %s, which the proxy refuses', async (route) => {
    expect(await gateProblems(route)).toEqual([])
  })

  it('lets a signed-in request through to every guarded route', async () => {
    for (const route of ROUTES.filter((candidate) => EXEMPT[candidate] === undefined)) {
      for (const pathname of samplePaths(route)) {
        const response = await proxy(proxyRequest(pathname, { method: 'POST', signedIn: true }))
        expect(passedThrough(response), pathname).toBe(true)
      }
    }
  })
})
