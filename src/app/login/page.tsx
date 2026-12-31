import type { Metadata } from 'next'
import { Bell, CalendarClock, Users } from 'lucide-react'
import Link from 'next/link'

import { auth, signIn, signOut } from '@/auth'
import { BrandCrest } from '@/components/layout/brand-mark'
import { LoginAmbient } from '@/components/login/login-ambient'
import { CHOOSE_ACCOUNT, LOGIN_ACCOUNT_PARAM, loginCallbackTarget } from '@/lib/login-callback'
import { publicPageMetadata } from '@/lib/public-page-metadata'
import { Button, MagneticButton } from '@/lib/ui'
import { ensureDefaultUsername } from '@/server/default-username'
import { GOOGLE_CONNECT_HOME } from '@/server/google-link-refusal'

export const metadata: Metadata = publicPageMetadata({
  path: '/login',
  title: 'Sign in | Cybond',
  description:
    'Sign in to Cybond with your Google account. Signing in shares only your name, email address and profile image, never your calendar.',
})

// Each line must stay true to the code (cybond-specs#16): Cy plans around
// fixed events, habits carry a weekly target (a streak only counts met weeks), event
// visibility decides what friends see, and reminders arrive as push messages.
const FEATURES = [
  { icon: CalendarClock, text: 'Plans your week around your fixed events' },
  { icon: Users, text: 'Habits with weekly targets; friends see only what you share' },
  { icon: Bell, text: 'Reminders on your phone' },
] as const

/** Google's own parameter: ask which account, even in a browser that holds only one. */
const ASK_WHICH_ACCOUNT = { prompt: 'select_account' } as const

// 44px tall, so each policy link is a full phone tap target.
const POLICY_LINK_CLASS = 'inline-flex min-h-11 items-center underline-offset-4 hover:underline'

/**
 * Plain markup, like `PublicHome`: no `StaggerReveal`/`SplitText`. Their
 * initial state is `opacity:0` in the served HTML, so without JavaScript (or
 * for a crawler reading the raw page) the heading, the sign-in button and the
 * policy links were invisible. No block here may start hidden.
 */
interface LoginPageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>
}

/**
 * What to call someone already signed in: their display name, trimmed, else
 * (when it is empty or only spaces) their username, never their email. None
 * when the session has no person behind it.
 */
async function signedInName(): Promise<string | null> {
  const user = (await auth())?.user
  if (!user?.id) return null
  return user.name?.trim() || (await ensureDefaultUsername(user.id))
}

interface SignedInProps {
  readonly name: string
  readonly callbackUrl: string
  readonly connectRefused: boolean
}

/**
 * One Google account per person at sign-in (docs/agents/auth-and-google.md):
 * someone already signed in gets Continue and Sign out, never the Google
 * button. A refused link lands here too (`src/server/google-link-refusal.ts`):
 * from a calendar connect, with `?google=connect`, it says only to connect the
 * sign-in account, and Continue goes back to Settings.
 */
function SignedIn({ name, callbackUrl, connectRefused }: SignedInProps): React.JSX.Element {
  return (
    <div className="flex w-full flex-col items-center gap-3 text-center">
      {connectRefused ? (
        <p role="status" className="text-foreground text-sm font-medium">
          Connect the Google account you sign in with.
        </p>
      ) : (
        <p className="text-muted-foreground w-full text-sm leading-relaxed wrap-break-word">
          {`You're signed in as ${name}. Sign out first to use another Google account.`}
        </p>
      )}
      {/* Never buttonVariants() here: the ui barrel is a client module. */}
      <Button asChild size="lg" className="w-full">
        <Link href={connectRefused ? GOOGLE_CONNECT_HOME : callbackUrl}>Continue</Link>
      </Button>
      <form
        className="w-full"
        action={async () => {
          'use server'
          await signOut({ redirectTo: '/login' })
        }}
      >
        <Button type="submit" variant="outline" size="lg" className="w-full">
          Sign out
        </Button>
      </form>
    </div>
  )
}

/**
 * `callbackUrl` is where the person was when they were sent here: by the
 * proxy, by a signed-out API call or by the OAuth authorize endpoint. It is
 * attacker-controlled, so it is honoured only as a same-origin relative path
 * to a page (`loginCallbackTarget`, cybond-specs#37, #461); anything else
 * signs in to the home page. It rides in a hidden field, and the action
 * checks it again: a forged POST can put anything there.
 */
export default async function LoginPage({
  searchParams,
}: LoginPageProps): Promise<React.JSX.Element> {
  const params = await searchParams
  const callbackUrl = loginCallbackTarget(params.callbackUrl)
  const name = await signedInName()
  return (
    <main className="bg-background relative flex min-h-dvh flex-col items-center justify-center px-4">
      <LoginAmbient />
      <div className="relative flex w-full max-w-sm flex-col items-center gap-8 py-12">
        <div className="flex flex-col items-center gap-3 text-center">
          <BrandCrest className="text-accent-text size-12" />
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">Cybond</h1>
          <p className="text-foreground text-lg font-medium">A calendar that plans around you.</p>
          <p className="text-muted-foreground text-sm leading-relaxed">
            Tell Cy your habits and goals, and Cy finds time for them in your week.
          </p>
        </div>

        <ul aria-label="What Cybond does" className="flex w-full flex-col gap-3">
          {FEATURES.map(({ icon: Icon, text }) => (
            <li key={text} className="text-foreground flex items-start gap-3 text-sm">
              <Icon className="text-accent-text mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {text}
            </li>
          ))}
        </ul>

        {/* Settings → Delete account ends here. The address is the visitor's own,
            so the line only ever repeats what it says to someone signed out. */}
        {!name && params.account === 'deleted' && (
          <p role="status" className="text-foreground text-center text-sm font-medium">
            Your account is deleted.
          </p>
        )}

        {name ? (
          <SignedIn
            name={name}
            callbackUrl={callbackUrl}
            connectRefused={params.google === 'connect'}
          />
        ) : (
          <form
            className="flex w-full flex-col items-center gap-3"
            action={async (formData: FormData) => {
              'use server'
              const back = formData.get('callbackUrl')
              const options = {
                redirectTo: loginCallbackTarget(typeof back === 'string' ? back : undefined),
              }
              // After "Not you?" on the consent page: Google would otherwise sign
              // the same person straight back in.
              if (formData.get(LOGIN_ACCOUNT_PARAM) === CHOOSE_ACCOUNT) {
                await signIn('google', options, ASK_WHICH_ACCOUNT)
              } else {
                await signIn('google', options)
              }
            }}
          >
            <input type="hidden" name="callbackUrl" value={callbackUrl} />
            {params[LOGIN_ACCOUNT_PARAM] === CHOOSE_ACCOUNT && (
              <input type="hidden" name={LOGIN_ACCOUNT_PARAM} value={CHOOSE_ACCOUNT} />
            )}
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
            {/* True to the code: sign-in asks only for `openid email profile`;
              calendar access is the separate connect flow
              (docs/agents/auth-and-google.md). Change this when that changes. */}
            <p className="text-muted-foreground text-center text-xs leading-relaxed">
              Signing in shares your name, email address and profile photo. Google asks about your
              calendar only if you connect it later.
            </p>
          </form>
        )}

        {/*
          A signed-out visitor or crawler reaches the policy pages by following
          links from `/` (the public home) or `/login`, so both carry them. The
          sitemap lists them too, but AdSense review follows links from the
          live site.
        */}
        <p className="text-muted-foreground flex items-center gap-4 text-sm">
          <Link href="/privacy" className={POLICY_LINK_CLASS}>
            Privacy
          </Link>
          <Link href="/terms" className={POLICY_LINK_CLASS}>
            Terms
          </Link>
        </p>
      </div>
    </main>
  )
}
