import type { Metadata } from 'next'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { openSession, signInWithGoogle, signOut } from '@/auth'
import { BrandCrest } from '@/components/layout/brand-mark'
import { LoginAmbient } from '@/components/login/login-ambient'
import { VerifyStep } from '@/components/login/verify-step'
import { loginCallbackTarget, loginPath, withoutConfirmed } from '@/lib/login-callback'
import { Button } from '@/lib/ui'
import { provenAt } from '@/server/mfa/actor'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { listPasskeys } from '@/server/mfa/passkeys'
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
  const { session, pending } = await openSession()
  if (session === null) redirect(loginPath(target))
  if (!pending && isFresh(provenAt(session))) redirect(target)
  const [passkeys, authenticator] = await Promise.all([
    listPasskeys(session.user.id),
    authenticatorSince(session.user.id),
  ])
  const hasPasskey = passkeys.length > 0
  const hasAuthenticator = authenticator !== null
  const hasSecondStep = hasPasskey || hasAuthenticator

  return (
    <main className="bg-background relative flex min-h-dvh flex-col items-center justify-center px-4">
      <LoginAmbient />
      <div className="relative flex w-full max-w-sm flex-col gap-6 py-12">
        <div className="flex flex-col items-center gap-3 text-center">
          <BrandCrest className="text-accent-text size-12" />
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            Confirm it&apos;s you
          </h1>
          <p className="text-muted-foreground text-sm leading-relaxed break-words">
            {`Signed in as ${session.user.email}.`}
            {pending ? null : ` ${STEP_UP}`}
          </p>
        </div>
        {hasSecondStep ? (
          <VerifyStep target={target} hasPasskey={hasPasskey} hasAuthenticator={hasAuthenticator} />
        ) : (
          <form
            action={async (formData: FormData) => {
              'use server'
              const back = formData.get('callbackUrl')
              await signInWithGoogle(
                loginCallbackTarget(typeof back === 'string' ? back : undefined),
              )
            }}
          >
            <input type="hidden" name="callbackUrl" value={target} />
            <Button type="submit" className="min-h-11 w-full">
              Sign in again with Google
            </Button>
          </form>
        )}
        {!pending && (
          <Button asChild variant="outline" className="min-h-11 w-full">
            <Link href={withoutConfirmed(target)}>Not now</Link>
          </Button>
        )}
        <form
          action={async () => {
            'use server'
            await signOut()
          }}
        >
          <Button type="submit" variant="ghost" className="min-h-11 w-full">
            Use a different account
          </Button>
        </form>
      </div>
    </main>
  )
}
