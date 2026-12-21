import { describe, expect, it, vi } from 'vitest'
import nextConfig from '../../next.config'

describe('next.config redirects', () => {
  it.each(['/habits', '/activities'])(
    'permanently redirects %s to /events (query, incl. ?edit=, passes through)',
    async (source) => {
      const redirects = await nextConfig.redirects!()
      expect(redirects).toContainEqual({ source, destination: '/events', permanent: true })
    },
  )

  it('permanently redirects /feed to /friends, where people search now lives', async () => {
    const redirects = await nextConfig.redirects!()
    expect(redirects).toContainEqual({
      source: '/feed',
      destination: '/friends',
      permanent: true,
    })
  })

  // The /chat index is gone: Reflections is the one home for Cy. Temporary, so
  // no browser pins the old address to it; `/chat/<id>` is another path.
  it('redirects the bare /chat index to /reflections and no deeper chat path', async () => {
    const redirects = await nextConfig.redirects!()
    expect(redirects).toContainEqual({
      source: '/chat',
      destination: '/reflections',
      permanent: false,
    })
    expect(redirects.filter((r) => r.source.startsWith('/chat'))).toHaveLength(1)
  })
})

async function cspDirectives(): Promise<Map<string, readonly string[]>> {
  const rules = await nextConfig.headers!()
  const everyRoute = rules.find((rule) => rule.source === '/(.*)')
  const csp = everyRoute?.headers.find((h) => h.key === 'Content-Security-Policy')?.value ?? ''
  const directives = new Map<string, readonly string[]>()
  for (const part of csp.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/)
    if (name) directives.set(name, sources)
  }
  return directives
}

// upgrade-insecure-requests breaks fetch redirects on an http origin (localhost
// dev/e2e), so it is omitted only when NEXT_PUBLIC_APP_URL is http (#484).
describe('next.config Content-Security-Policy (upgrade-insecure-requests, #484)', () => {
  async function directivesWithAppUrl(
    appUrl: string | undefined,
  ): Promise<Map<string | undefined, boolean>> {
    const previous = process.env.NEXT_PUBLIC_APP_URL
    if (appUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL
    else process.env.NEXT_PUBLIC_APP_URL = appUrl
    try {
      vi.resetModules()
      const fresh = (await import('../../next.config')).default
      const rules = await fresh.headers!()
      const csp = rules[0]?.headers.find((h) => h.key === 'Content-Security-Policy')?.value ?? ''
      return new Map(csp.split(';').map((part) => [part.trim().split(/\s+/)[0], true]))
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_APP_URL
      else process.env.NEXT_PUBLIC_APP_URL = previous
    }
  }

  it('keeps the directive for an https app URL', async () => {
    expect(
      (await directivesWithAppUrl('https://example.test')).has('upgrade-insecure-requests'),
    ).toBe(true)
  })

  it('keeps the directive when no app URL is configured', async () => {
    expect((await directivesWithAppUrl(undefined)).has('upgrade-insecure-requests')).toBe(true)
  })

  it('omits the directive for an http app URL', async () => {
    const directives = await directivesWithAppUrl('http://localhost:3000')
    expect(directives.has('upgrade-insecure-requests')).toBe(false)
    expect(directives.has('frame-ancestors')).toBe(true)
  })
})

// Hosts from Google's published AdSense + Funding Choices CSP guidance (#129).
// Pinned exactly, so a removed host and a stray widening both fail here.
describe('next.config Content-Security-Policy (AdSense, #129)', () => {
  it('allows the AdSense loader, its tag hosts, ad-quality checks and the consent message', async () => {
    const scriptSrc = (await cspDirectives()).get('script-src')
    expect(scriptSrc).toEqual([
      "'self'",
      "'unsafe-eval'",
      "'unsafe-inline'",
      'https://pagead2.googlesyndication.com',
      'https://partner.googleadservices.com',
      'https://tpc.googlesyndication.com',
      'https://www.googletagservices.com',
      'https://fundingchoicesmessages.google.com',
      'https://*.adtrafficquality.google',
      'https://ep2.adtrafficquality.google',
    ])
  })

  it('allows the ad, safeframe, consent and ad-quality frames, and keeps same-origin frames', async () => {
    const frameSrc = (await cspDirectives()).get('frame-src')
    expect(frameSrc).toEqual([
      "'self'",
      'https://googleads.g.doubleclick.net',
      'https://tpc.googlesyndication.com',
      'https://*.safeframe.googlesyndication.com',
      'https://www.google.com',
      'https://*.adtrafficquality.google',
    ])
  })

  it('allows the ad, consent and ad-quality requests, and keeps same-origin fetches', async () => {
    const connectSrc = (await cspDirectives()).get('connect-src')
    expect(connectSrc).toEqual([
      "'self'",
      'https://pagead2.googlesyndication.com',
      'https://*.g.doubleclick.net',
      'https://fundingchoicesmessages.google.com',
      'https://*.adtrafficquality.google',
      'https://ep1.adtrafficquality.google',
      'https://adservice.google.com',
    ])
  })

  it('keeps the same-origin default and the https image allowance', async () => {
    const directives = await cspDirectives()
    expect(directives.get('default-src')).toEqual(["'self'"])
    expect(directives.get('img-src')).toEqual(expect.arrayContaining(['https:']))
  })
})

// The installable app (cybond-specs#5): /sw.js registers under worker-src,
// which falls back to script-src, and /manifest.webmanifest loads under
// manifest-src, which falls back to default-src. A directive of either name
// added later would replace that fallback, so it must keep 'self'.
describe('next.config Content-Security-Policy (installable app)', () => {
  it('lets the page register the same-origin service worker', async () => {
    const directives = await cspDirectives()
    const workerSrc = directives.get('worker-src') ?? directives.get('script-src')
    expect(workerSrc).toContain("'self'")
  })

  it('lets the page load the same-origin manifest', async () => {
    const directives = await cspDirectives()
    const manifestSrc = directives.get('manifest-src') ?? directives.get('default-src')
    expect(manifestSrc).toContain("'self'")
  })
})

/**
 * The headers Next sends for `path`: every matching rule, a later one winning
 * a key (Next's documented merge). Sources here are `/(.*)` or `/x/:path*`.
 */
async function headersFor(path: string): Promise<Map<string, string>> {
  const merged = new Map<string, string>()
  for (const rule of await nextConfig.headers!()) {
    const pattern = new RegExp(`^${rule.source.replace('/:path*', '(?:/.*)?')}$`)
    if (!pattern.test(path)) continue
    for (const { key, value } of rule.headers) merged.set(key, value)
  }
  return merged
}

// Clickjacking (cybond-specs#37, design note §11): no other site may frame
// the consent page, or it could overlay the Allow button.
describe('next.config framing headers on the OAuth consent page', () => {
  it("refuses every frame ancestor through CSP frame-ancestors 'none'", async () => {
    const csp = (await headersFor('/oauth/consent')).get('Content-Security-Policy') ?? ''
    const directives = csp.split(';').map((part) => part.trim().split(/\s+/))
    expect(directives.find(([name]) => name === 'frame-ancestors')).toEqual([
      'frame-ancestors',
      "'none'",
    ])
  })

  it('keeps X-Frame-Options for browsers without frame-ancestors', async () => {
    const xfo = (await headersFor('/oauth/consent')).get('X-Frame-Options')
    expect(['DENY', 'SAMEORIGIN']).toContain(xfo)
  })
})
