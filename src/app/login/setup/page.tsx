import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { openSession } from '@/auth'
import { EmailSignIn } from '@/components/login/email-sign-in'
import { SetUpEmail } from '@/components/login/set-up-email'
import { GoogleAgain, GoogleFirst, UseAnotherAccount } from '@/components/login/sign-in-again'
import { StepPage } from '@/components/login/step-page'
import { AuthenticatorSetup } from '@/components/security/authenticator-setup'
import { PasskeyList } from '@/components/security/passkey-list'
import { loginCallbackTarget, loginPath, verifyPath } from '@/lib/login-callback'
import { Button } from '@/lib/ui'
import { signsInByEmailOnly } from '@/server/auth/google-account'
import { setUpOwes } from '@/server/mfa/actor'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { listPasskeys } from '@/server/mfa/passkeys'
import { resetNeedsGoogle } from '@/server/mfa/reset'

export const metadata: Metadata = {
  title: 'Set up your second step | Cybond',
  robots: { index: false, follow: false },
}

interface SetUpPageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>
}

/**
 * Where a session goes whose account must have a second step and has none
 * (docs/agents/mfa.md). Adding the first one opens the session and draws this
 * page again, so it stays put: the new recovery codes are still on screen.
 */
export default async function SetUpPage({
  searchParams,
}: SetUpPageProps): Promise<React.JSX.Element> {
  const target = loginCallbackTarget((await searchParams).callbackUrl)
  const { session, pending, mustSetUp } = await openSession()
  if (session === null) redirect(loginPath(target))
  if (pending && !mustSetUp) redirect(verifyPath(target))
  const owes = mustSetUp ? setUpOwes(session) : null
  if (owes === 'email') {
    const googleFirst = await resetNeedsGoogle(session)
    return (
      <StepPage
        title="Set up your second step"
        intro={
          googleFirst
            ? `Signed in as ${session.user.email}. Your old second step was reset, so you need to set up a new one.`
            : `Signed in as ${session.user.email}. Your old second step was reset, so first we email a code to that address.`
        }
      >
        {googleFirst ? <GoogleFirst target={target} /> : <SetUpEmail target={target} />}
        <UseAnotherAccount />
      </StepPage>
    )
  }
  if (owes !== null) {
    return (
      <StepPage
        title="Set up your second step"
        intro={`Signed in as ${session.user.email}. It has been a while, so sign in once more first.`}
      >
        {(await signsInByEmailOnly(session.user.id)) ? (
          <EmailSignIn target={target} email={session.user.email} />
        ) : (
          <GoogleAgain target={target} />
        )}
        <UseAnotherAccount />
      </StepPage>
    )
  }
  const [passkeys, authenticator] = await Promise.all([
    listPasskeys(session.user.id),
    authenticatorSince(session.user.id),
  ])
  const added = passkeys.length > 0 || authenticator !== null
  if (!added && !mustSetUp) redirect(target)

  return (
    <StepPage
      title="Set up your second step"
      intro={
        added
          ? 'You are all set. Add another one if you like, in case you lose this one.'
          : `Signed in as ${session.user.email}. Add a passkey or an authenticator app to open your account.`
      }
    >
      <div className="flex flex-col gap-3 [&_button]:w-full">
        <PasskeyList passkeys={passkeys.map(({ id, name }) => ({ id, name, detail: 'Added' }))} />
        <AuthenticatorSetup detail={authenticator === null ? null : 'Your app is set up.'} />
      </div>
      {added ? (
        <Button asChild className="min-h-11 w-full">
          <a href={target}>Continue</a>
        </Button>
      ) : (
        <UseAnotherAccount />
      )}
    </StepPage>
  )
}
