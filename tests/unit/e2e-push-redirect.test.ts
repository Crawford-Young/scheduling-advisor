import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The redirect that keeps a signed-in e2e run off the browser push services
// (tests/e2e/support/push-redirect.mjs). It is loaded into the dev server, so
// an unset port must not become NaN there: every push would then throw.

const DEFAULT_PORT = 4604
const realRequest = https.request

/** The port a push goes to when the module is loaded with this environment. */
async function redirectedPort(env: string | undefined): Promise<unknown> {
  vi.stubEnv('E2E_FAKE_PUSH_PORT', env)
  vi.resetModules()
  await import('../e2e/support/push-redirect.mjs')
  https.request({ hostname: 'fcm.googleapis.com', path: '/fcm/send/x', method: 'POST' })
  const [options] = vi.mocked(http.request).mock.lastCall as unknown as [{ port: unknown }]
  return options.port
}

beforeEach(() => {
  vi.spyOn(http, 'request').mockReturnValue({} as never)
})
afterEach(() => {
  https.request = realRequest
  syncBuiltinESMExports()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it.each([
  ['the port it is given', '4714', 4714],
  ['the default when it is given none', undefined, DEFAULT_PORT],
  ['the default when it is given an empty one', '', DEFAULT_PORT],
])('sends a push to %s', async (_, env, port) => {
  expect(await redirectedPort(env)).toBe(port)
})
