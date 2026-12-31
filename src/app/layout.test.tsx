import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { INTRO_GATE_SCRIPT } from '@/lib/intro-preference'
import { TOAST_DESKTOP_BOTTOM } from '@/lib/tab-bar'
import RootLayout from './layout'
import NotFound from './not-found'

vi.mock('next/font/google', () => ({
  Geist: () => ({ variable: 'font-geist-sans' }),
  Geist_Mono: () => ({ variable: 'font-geist-mono' }),
}))
vi.mock('@vercel/analytics/next', () => ({ Analytics: () => <i data-analytics /> }))
vi.mock('@vercel/speed-insights/next', () => ({
  SpeedInsights: () => <i data-speed-insights />,
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  Toaster: (props: {
    readonly offset?: { readonly bottom?: string }
    readonly mobileOffset?: { readonly bottom?: string }
  }) => <i data-toaster={props.mobileOffset?.bottom} data-offset={props.offset?.bottom} />,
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

describe('RootLayout — Analytics and Speed Insights', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('renders neither under next dev, where their debug scripts are blocked by the CSP', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('VERCEL', '1')
    const html = await renderRoot(<p>page</p>)
    expect(html).not.toContain('data-analytics')
    expect(html).not.toContain('data-speed-insights')
  })

  it('renders both in production on Vercel, which serves the scripts same-origin', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('VERCEL', '1')
    const html = await renderRoot(<p>page</p>)
    expect(html).toContain('data-analytics')
    expect(html).toContain('data-speed-insights')
  })

  it('renders neither in production off Vercel, where /_vercel/* 404s (#118)', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('VERCEL', '')
    const html = await renderRoot(<p>page</p>)
    expect(html).not.toContain('data-analytics')
    expect(html).not.toContain('data-speed-insights')
  })
})

describe('RootLayout — toasts', () => {
  it('mounts the one Toaster for every page, lifting phone toasts above the tab bar', async () => {
    const html = await renderRoot(<p>page</p>)
    expect(html.match(/data-toaster/g)).toHaveLength(1)
    expect(html).toContain('data-toaster="calc(var(--tab-bar-clearance) + 0.5rem)"')
  })

  it('mounts it in the layer that lets a notice be pressed over an open dialog', async () => {
    const html = await renderRoot(<p>page</p>)
    expect(html).toMatch(/<div class="contents [^"]*pointer-events-auto[^"]*"><i data-toaster/)
  })

  it('lifts desktop toasts by the offset that clears the reminder card', async () => {
    const html = await renderRoot(<p>page</p>)
    expect(html).toContain(`data-offset="${TOAST_DESKTOP_BOTTOM}"`)
  })
})
