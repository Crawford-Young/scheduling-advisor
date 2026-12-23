import type { Metadata } from 'next'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { openSession } from '@/auth'
import { GoogleAgain, UseAnotherAccount } from '@/components/login/sign-in-again'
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
import { provenAt } from '@/server/mfa/actor'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { listPasskeys } from '@/server/mfa/passkeys'
import { canReset } from '@/server/mfa/reset-notices'
import { isFresh } from '@/server/mfa/state'

export const metadata: Metadata = {
  title: "Confirm it's you | Cybond",
  robots: { index: false, follow: false },
}

const STEP_UP =
  'You are changing how your account is opened or what it is connected to, and it has been a while since you signed in.'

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
      ) : (
        <GoogleAgain target={target} />
      )}
      {pending ? (
        canReset(session) && (
          <Button asChild variant="link" className="min-h-11 w-full">
            <Link href={RESET_PATH}>Lost your device and your codes?</Link>
          </Button>
        )
      ) : (
        <Button asChild variant="outline" className="min-h-11 w-full">
          <Link href={withoutConfirmed(target)}>Not now</Link>
        </Button>
      )}
      <UseAnotherAccount />
    </StepPage>
  )
}
