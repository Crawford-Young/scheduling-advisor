// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The cron routes: the two Vercel Cron ones (#405) and the reminder sender
// (cybond-specs#5). Each is GET only, always dynamic, and runs its own job exactly once behind the CRON_SECRET bearer, never otherwise.

const { runOAuthSweep, cleanupConversations, sendReminders, reportError } = vi.hoisted(() => ({
  runOAuthSweep: vi.fn(),
  cleanupConversations: vi.fn(),
  sendReminders: vi.fn(),
  reportError: vi.fn(),
}))

vi.mock('@/server/cron/oauth-sweep', () => ({ runOAuthSweep }))
vi.mock('@/server/cron/cleanup-conversations', () => ({ cleanupConversations }))
vi.mock('@/server/cron/send-reminders', () => ({ sendReminders }))
vi.mock('@/lib/report-error', () => ({ reportError }))

const sweepRoute = await import('@/app/api/cron/oauth-sweep/route')
const cleanupRoute = await import('@/app/api/cron/cleanup-conversations/route')
const remindersRoute = await import('@/app/api/cron/send-reminders/route')

const SECRET = 'route-test-cron-secret'
const SWEEP_COUNTS = { codes: 1, tokens: 2, grants: 3, clients: 4, audit: 5, keptGrants: 6 }
const CLEANUP_COUNTS = { conversations: 6 }
const REMINDER_COUNTS = { claimed: 2, sent: 3 }

interface CronRoute {
  readonly name: string
  readonly module: Record<string, unknown>
  readonly job: ReturnType<typeof vi.fn>
  readonly other: ReturnType<typeof vi.fn>
  readonly counts: object
}

const ROUTES: readonly CronRoute[] = [
  {
    name: 'oauth-sweep',
    module: sweepRoute,
    job: runOAuthSweep,
    other: cleanupConversations,
    counts: SWEEP_COUNTS,
  },
  {
    name: 'cleanup-conversations',
    module: cleanupRoute,
    job: cleanupConversations,
    other: runOAuthSweep,
    counts: CLEANUP_COUNTS,
  },
  {
    name: 'send-reminders',
    module: remindersRoute,
    job: sendReminders,
    other: cleanupConversations,
    counts: REMINDER_COUNTS,
  },
]

function get(route: CronRoute, authorization?: string): Promise<Response> {
  const handler = route.module.GET as (request: Request) => Promise<Response>
  const headers = authorization === undefined ? undefined : { authorization }
  return handler(new Request(`https://example.test/api/cron/${route.name}`, { headers }))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('CRON_SECRET', SECRET)
  runOAuthSweep.mockResolvedValue(SWEEP_COUNTS)
  cleanupConversations.mockResolvedValue(CLEANUP_COUNTS)
  sendReminders.mockResolvedValue(REMINDER_COUNTS)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe.each(ROUTES)('GET /api/cron/$name', (route) => {
  it('exports GET only and is always dynamic', () => {
    expect(typeof route.module.GET).toBe('function')
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      expect(route.module[method]).toBeUndefined()
    }
    expect(route.module.dynamic).toBe('force-dynamic')
  })

  it('runs its job once on the right bearer and answers the counts', async () => {
    const response = await get(route, `Bearer ${SECRET}`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(route.counts)
    expect(route.job).toHaveBeenCalledTimes(1)
    expect(route.other).not.toHaveBeenCalled()
  })

  it('refuses with 503 and runs nothing when CRON_SECRET is unset', async () => {
    vi.stubEnv('CRON_SECRET', undefined)
    const response = await get(route, 'Bearer ')
    expect(response.status).toBe(503)
    expect(route.job).not.toHaveBeenCalled()
  })

  it.each([
    ['a missing header', undefined],
    ['a wrong header', `Bearer ${'y'.repeat(SECRET.length)}`],
    ['a length-mismatched header', `Bearer ${SECRET.slice(0, -1)}`],
  ])('refuses %s with 401 and runs nothing', async (_label, header) => {
    const response = await get(route, header)
    expect(response.status).toBe(401)
    expect(route.job).not.toHaveBeenCalled()
  })
})

// The proxy skips everything under /api/cron/, so a route there with no gate
// would be public. Every file anywhere under the folder must be one of the
// gated routes above, and each of those must go through handleCronRequest.
describe('the cron route folder', () => {
  const dir = join(process.cwd(), 'src/app/api/cron')

  it('holds only the route files this file proves are gated, at any depth', () => {
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
      .sort()
    expect(files).toEqual(ROUTES.map((route) => join(route.name, 'route.ts')).sort())
  })

  it.each(ROUTES)('routes $name through handleCronRequest', (route) => {
    const source = readFileSync(join(dir, route.name, 'route.ts'), 'utf8')
    expect(source).toMatch(/\bhandleCronRequest\(/)
  })
})
