import { describe, expect, it } from 'vitest'
import nextConfig from '../../next.config'

describe('next.config redirects', () => {
  it('permanently redirects /activities to /habits (query, incl. ?edit=, passes through)', async () => {
    const redirects = await nextConfig.redirects!()
    expect(redirects).toContainEqual({
      source: '/activities',
      destination: '/habits',
      permanent: true,
    })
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

describe('next.config Content-Security-Policy (AdSense, #129)', () => {
  it('allows the AdSense loader, its tag host and the consent message scripts', async () => {
    const scriptSrc = (await cspDirectives()).get('script-src')
    expect(scriptSrc).toEqual(
      expect.arrayContaining([
        "'self'",
        'https://pagead2.googlesyndication.com',
        'https://www.googletagservices.com',
        'https://fundingchoicesmessages.google.com',
      ]),
    )
  })

  it('allows the ad frames and keeps same-origin frames', async () => {
    const frameSrc = (await cspDirectives()).get('frame-src')
    expect(frameSrc).toEqual(
      expect.arrayContaining([
        "'self'",
        'https://googleads.g.doubleclick.net',
        'https://tpc.googlesyndication.com',
        'https://*.safeframe.googlesyndication.com',
      ]),
    )
  })

  it('allows the ad requests and keeps same-origin fetches', async () => {
    const connectSrc = (await cspDirectives()).get('connect-src')
    expect(connectSrc).toEqual(
      expect.arrayContaining([
        "'self'",
        'https://pagead2.googlesyndication.com',
        'https://*.g.doubleclick.net',
        'https://fundingchoicesmessages.google.com',
      ]),
    )
  })

  it('keeps the same-origin default and the https image allowance', async () => {
    const directives = await cspDirectives()
    expect(directives.get('default-src')).toEqual(["'self'"])
    expect(directives.get('img-src')).toEqual(expect.arrayContaining(['https:']))
  })
})
