import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { SignInCode } from '@/components/login/sign-in-code'
import { GoogleAgain } from '@/components/login/sign-in-again'
import { StepPage } from '@/components/login/step-page'
import {
  DEFAULT_LOGIN_REDIRECT,
  LOGIN_PATH,
  loginCallbackTarget,
  loginPath,
} from '@/lib/login-callback'
import { Button } from '@/lib/ui'
import {
  openSignInTicket,
  SIGN_IN_COOKIE,
  SIGNED_IN_MARK,
  type SignInTicket,
} from '@/server/auth/sign-in-code-cookie'
import { emailIsOn } from '@/server/email/send'

export const metadata: Metadata = {
  title: 'Check your email | Cybond',
  robots: { index: false, follow: false },
}

const MS_PER_SECOND = 1000

const openNow = (value: string | undefined): SignInTicket | null =>
  openSignInTicket(value, Math.floor(Date.now() / MS_PER_SECOND))

/**
 * Where the code /login emailed is typed (docs/agents/auth-and-google.md). It
 * shows only what this browser asked with, and never whether an account exists.
 * Next draws it once more in the answer to the accepted code, so a browser that
 * has just signed in stays here until it leaves for its page.
 */
export default async function SignInCodePage(): Promise<React.JSX.Element> {
  const held = emailIsOn() ? (await cookies()).get(SIGN_IN_COOKIE)?.value : undefined
  if (held === SIGNED_IN_MARK) {
    return (
      <StepPage title="You are signed in" intro="Continue to Cybond.">
        <Button asChild variant="outline" className="min-h-11 w-full">
          <a href={DEFAULT_LOGIN_REDIRECT}>Continue</a>
        </Button>
      </StepPage>
    )
  }
  const ticket = openNow(held)
  if (ticket === null) redirect(LOGIN_PATH)
  const target = loginCallbackTarget(ticket.returnTo)
  const startAgain = loginPath(target)
  return (
    <StepPage
      title="Check your email"
      intro={`We sent a code to ${ticket.email}. Type it here to sign in.`}
    >
      <SignInCode
        startAgain={startAgain}
        google={<GoogleAgain target={target} label="Continue with Google" />}
      />
      <Button asChild variant="outline" className="min-h-11 w-full">
        <Link href={startAgain}>Use a different address</Link>
      </Button>
    </StepPage>
  )
}
