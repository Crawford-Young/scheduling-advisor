import { test as base } from '@playwright/test'

export { expect } from '@playwright/test'

// The ad hosts next.config.ts's CSP names. These domains serve only ads, so
// every subdomain goes; on google.com only the two ad hosts themselves do.
const AD_DOMAINS = [
  'googlesyndication.com',
  'doubleclick.net',
  'googletagservices.com',
  'googleadservices.com',
  'adtrafficquality.google',
] as const
const AD_HOSTNAMES: readonly string[] = [
  'fundingchoicesmessages.google.com',
  'adservice.google.com',
]

export function isAdHost(hostname: string): boolean {
  return (
    AD_HOSTNAMES.includes(hostname) ||
    AD_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))
  )
}

/**
 * Playwright's `test` for signed-in specs: no page of the test's own `context`
 * loads the real ad script, so no run depends on the network or on a live ad's
 * box. A context a spec opens itself (`browser.newContext()`) is not covered.
 */
export const test = base.extend({
  context: async ({ context }, provide) => {
    await context.route(
      (url) => isAdHost(url.hostname),
      (route) => route.abort(),
    )
    await provide(context)
  },
})
