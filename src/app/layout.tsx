import type { Metadata } from 'next'
import { Geist, Geist_Mono } from 'next/font/google'
import './globals.css'
import { ThemeProvider } from '@/components/providers/theme-provider'
import { BrowserErrorReporter } from '@/components/providers/browser-error-reporter'
import { Analytics } from '@vercel/analytics/next'
import { SpeedInsights } from '@vercel/speed-insights/next'
import { INTRO_GATE_SCRIPT } from '@/lib/intro-preference'
import { SITE_URL } from '@/lib/site-routes'
import { ADSENSE_ACCOUNT_META } from '@/lib/adsense'
import { NoticeLayer } from '@/components/providers/notice-layer'
import { Toaster } from '@/lib/ui'
import { TOAST_DESKTOP_BOTTOM, TOAST_MOBILE_BOTTOM } from '@/lib/tab-bar'

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
})

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
})

// Analytics and Speed Insights load debug scripts from va.vercel-scripts.com under `next dev`,
// which the CSP script-src blocks; production loads them same-origin from /_vercel/*, which
// exists only on Vercel (it sets VERCEL=1), so any other host would 404 them (#118).
const onVercelProduction = (): boolean =>
  process.env.NODE_ENV === 'production' && process.env.VERCEL === '1'

export const metadata: Metadata = {
  // Pinned to the constant, not env.NEXT_PUBLIC_APP_URL: a canonical origin is
  // a published fact about the host, not a per-env knob. The carsickyak host
  // shipped og:url = http://localhost:3000 to production from exactly that
  // wiring, invisible to every gate because the value is correct locally.
  metadataBase: new URL(SITE_URL),
  title: 'Cybond',
  description: 'Bond to what matters.',
  // Site-verification tag only, no ad code. Pages never set `other` (metadata
  // merges shallowly), so every page keeps it.
  other: { ...ADSENSE_ACCOUNT_META },
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode
}): Promise<React.JSX.Element> {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        {/* Decides the intro splash before first paint (#128); the splash
            itself mounts in the (app) layout only. */}
        <script dangerouslySetInnerHTML={{ __html: INTRO_GATE_SCRIPT }} />
      </head>
      <body className="bg-background text-foreground flex min-h-full flex-col">
        <BrowserErrorReporter />
        <ThemeProvider attribute="class" defaultTheme="dark" enableSystem disableTransitionOnChange>
          {children}
          {/* The one Toaster, so a notice also shows on public pages such as /login and
              /oauth/consent; phone toasts float above the (app) tab bar, wider ones
              above the session reminder card. Its layer lets a notice be pressed over an
              open dialog. */}
          <NoticeLayer>
            <Toaster
              offset={{ bottom: TOAST_DESKTOP_BOTTOM }}
              mobileOffset={{ bottom: TOAST_MOBILE_BOTTOM }}
            />
          </NoticeLayer>
        </ThemeProvider>
        {onVercelProduction() && (
          <>
            <Analytics />
            <SpeedInsights />
          </>
        )}
      </body>
    </html>
  )
}
