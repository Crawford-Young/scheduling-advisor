import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { INTRO_GATE_SCRIPT } from '@/lib/intro-preference'
import RootLayout from './layout'
import NotFound from './not-found'

vi.mock('next/font/google', () => ({
  Geist: () => ({ variable: 'font-geist-sans' }),
  Geist_Mono: () => ({ variable: 'font-geist-mono' }),
}))
vi.mock('@vercel/analytics/next', () => ({ Analytics: () => null }))
vi.mock('@vercel/speed-insights/next', () => ({
  SpeedInsights: () => <i data-speed-insights />,
}))

async function renderRoot(children: React.ReactNode): Promise<string> {
  return renderToStaticMarkup(await RootLayout({ children }))
}

describe('RootLayout — intro splash gate (#128, #117)', () => {
  it('runs the intro gate script in <head>, before any content paints', async () => {
    const html = await renderRoot(<p>page</p>)
    const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'))
    expect(head).toContain('<script>')
    expect(head).toContain(INTRO_GATE_SCRIPT)
  })

  it('never covers the 404: it renders in the root layout, which carries no splash', async () => {
    const html = await renderRoot(<NotFound />)
    expect(html).toContain('Page not found')
    expect(html).not.toContain('data-intro-cover')
    expect(html).not.toMatch(/role="status"/)
  })
})

describe('RootLayout — Speed Insights', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('does not render it under next dev, where its debug script is blocked by the CSP', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    expect(await renderRoot(<p>page</p>)).not.toContain('data-speed-insights')
  })

  it('renders it in production, where the script is served from the same origin', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(await renderRoot(<p>page</p>)).toContain('data-speed-insights')
  })
})
