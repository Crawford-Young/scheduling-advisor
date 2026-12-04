import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { INTRO_GATE_SCRIPT } from '@/lib/intro-preference'
import RootLayout from './layout'
import NotFound from './not-found'

vi.mock('next/font/google', () => ({
  Geist: () => ({ variable: 'font-geist-sans' }),
  Geist_Mono: () => ({ variable: 'font-geist-mono' }),
}))
vi.mock('@vercel/analytics/next', () => ({ Analytics: () => null }))
vi.mock('@vercel/speed-insights/next', () => ({ SpeedInsights: () => null }))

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
