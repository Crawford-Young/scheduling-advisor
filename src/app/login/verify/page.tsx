import type { Metadata } from 'next'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { openSession } from '@/auth'
import { EmailSignIn } from '@/components/login/email-sign-in'
import { GoogleAgain, GoogleFirst, UseAnotherAccount } from '@/components/login/sign-in-again'
import { StepPage } from '@/components/login/step-page'
import { VerifyStep } from '@/components/login/verify-step'
import {
  loginCallbackTarget,
  loginPath,
  RESET_PATH,
  setUpPath,
  withoutConfirmed,
} from '@/lib/login-callback'
import { Button } from '@/lib/ui'
import { signsInByEmailOnly } from '@/server/auth/google-account'
import { provenAt } from '@/server/mfa/actor'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { listPasskeys } from '@/server/mfa/passkeys'
import { isReady, openResetOf, resetNeedsGoogle } from '@/server/mfa/reset'
import { canReset } from '@/server/mfa/reset-notices'
import { isFresh } from '@/server/mfa/state'

export const metadata: Metadata = {
  title: "Confirm it's you | Cybond",
  robots: { index: false, follow: false },
}

const STEP_UP =
  'What you are about to do affects how your account is protected, and it has been a while since you signed in.'

/** Where a reset stands, so someone who comes back to finish one finds it. */
async function lostDeviceLabel(userId: string): Promise<string> {
  const reset = await openResetOf(userId)
  if (reset === null) return 'Lost your device and your codes?'
  return isReady(reset) ? 'Finish your reset' : 'Your reset has started'
}

interface VerifyPageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>
}

/**
 * The second step of signing in, and where a change to the account sends
 * someone whose last proof is too old (docs/agents/mfa.md). It works from a
 * session that opens nothing yet, so it shows nothing about the account beyond
 * its address. `callbackUrl` is honoured only as on /login.
 */
export default async function VerifyPage({
  searchParams,
}: VerifyPageProps): Promise<React.JSX.Element> {
  const target = loginCallbackTarget((await searchParams).callbackUrl)
  const { session, pending, mustSetUp } = await openSession()
  if (session === null) redirect(loginPath(target))
  if (mustSetUp) redirect(setUpPath(target))
  if (!pending && isFresh(provenAt(session))) redirect(target)
  const [passkeys, authenticator] = await Promise.all([
    listPasskeys(session.user.id),
    authenticatorSince(session.user.id),
  ])
  const hasPasskey = passkeys.length > 0
  const hasAuthenticator = authenticator !== null
  const hasSecondStep = hasPasskey || hasAuthenticator
  const mayReset = pending && canReset(session)
  const googleFirst = mayReset && (await resetNeedsGoogle(session))
  const lostDevice = mayReset && !googleFirst ? await lostDeviceLabel(session.user.id) : null
  const emailAgain = !hasSecondStep && (await signsInByEmailOnly(session.user.id))

  return (
    <StepPage
      title="Confirm it's you"
      intro={
        <>
          {`Signed in as ${session.user.email}.`}
          {pending ? null : ` ${STEP_UP}`}
        </>
      }
    >
      {hasSecondStep ? (
        <VerifyStep target={target} hasPasskey={hasPasskey} hasAuthenticator={hasAuthenticator} />
      ) : emailAgain ? (
        <EmailSignIn target={target} email={session.user.email} />
      ) : (
        <GoogleAgain target={target} />
      )}
      {googleFirst && <GoogleFirst target={target} why="Need to reset your second step?" />}
      {lostDevice !== null && (
        <Button asChild variant="link" className="min-h-11 w-full">
          <Link href={RESET_PATH}>{lostDevice}</Link>
        </Button>
      )}
      {!pending && (
        <Button asChild variant="outline" className="min-h-11 w-full">
          <Link href={withoutConfirmed(target)}>Not now</Link>
        </Button>
      )}
      <UseAnotherAccount />
    </StepPage>
  )
}
