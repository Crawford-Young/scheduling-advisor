import type { Metadata } from 'next'
import { CalendarDays } from 'lucide-react'
import Link from 'next/link'

import { signIn } from '@/auth'
import { LoginAmbient } from '@/components/login/login-ambient'
import { publicPageMetadata } from '@/lib/public-page-metadata'
import { MagneticButton } from '@/lib/ui'

export const metadata: Metadata = publicPageMetadata({
  path: '/login',
  title: 'Sign in | Cybond',
  description:
    'Sign in to Cybond with your Google account. Signing in shares only your name, email address and profile image, never your calendar.',
})

/**
 * Plain markup, like `PublicHome`: no `StaggerReveal`/`SplitText`. Their
 * initial state is `opacity:0` in the served HTML, so without JavaScript (or
 * for a crawler reading the raw page) the heading, the sign-in button and the
 * policy links were invisible. No block here may start hidden.
 */
export default function LoginPage(): React.JSX.Element {
  return (
    <main className="bg-background relative flex min-h-screen flex-col items-center justify-center px-4">
      <LoginAmbient />
      <div className="relative flex w-full max-w-sm flex-col items-center gap-8">
        <div className="flex flex-col items-center gap-3">
          <div className="bg-accent-subtle flex h-12 w-12 items-center justify-center rounded-full">
            <CalendarDays className="text-accent h-6 w-6" aria-hidden="true" />
          </div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">Cybond</h1>
          <p className="text-muted-foreground text-center text-sm">Bond to what matters.</p>
        </div>

        <form
          action={async () => {
            'use server'
            await signIn('google', { redirectTo: '/' })
          }}
        >
          <MagneticButton
            type="submit"
            variant="outline"
            size="lg"
            className="flex w-full items-center justify-center gap-3"
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor">
              <path
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                fill="#4285F4"
              />
              <path
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                fill="#34A853"
              />
              <path
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                fill="#FBBC05"
              />
              <path
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                fill="#EA4335"
              />
            </svg>
            Continue with Google
          </MagneticButton>
        </form>

        {/*
          A signed-out visitor or crawler reaches the policy pages by following
          links from `/` (the public home) or `/login`, so both carry them. The
          sitemap lists them too, but AdSense review follows links from the
          live site.
        */}
        <p className="text-muted-foreground flex items-center gap-4 text-sm">
          <Link href="/privacy" className="underline-offset-4 hover:underline">
            Privacy
          </Link>
          <Link href="/terms" className="underline-offset-4 hover:underline">
            Terms
          </Link>
        </p>
      </div>
    </main>
  )
}
