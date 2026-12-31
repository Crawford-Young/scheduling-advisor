import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import Link from 'next/link'
import { redirect } from 'next/navigation'

import { auth, signOut } from '@/auth'
import { ConsentScreen } from '@/components/oauth/consent-screen'
import { env } from '@/env'
import { ownAccountName } from '@/server/oauth/account-name'
import { switchAccountPath } from '@/server/oauth/authorize'
import { checkConsent, consentView } from '@/server/oauth/consent'
import { CONSENT_COOKIE, CONSENT_COOKIE_OPTIONS, consentKey } from '@/server/oauth/consent-cookie'
import { mayConnect } from '@/server/oauth/first-party-clients'

// The consent page (cybond-specs#37, design note §2.3, §5, §11). The request
// comes only from the signed `__Host-` cookie GET /oauth/authorize set, bound
// to the auth() user. Every failed check renders the same problem view, so
// nothing reveals which check failed. Framing is refused by the site-wide
// CSP frame-ancestors 'none' (next.config.ts).

export const metadata: Metadata = {
  title: 'Connect an app',
  robots: { index: false, follow: false },
}

const MS_PER_SECOND = 1000
const PAGE_CLASS = 'flex min-h-dvh items-center justify-center px-6 py-16'

function nowSeconds(): number {
  return Math.floor(Date.now() / MS_PER_SECOND)
}

function ProblemView(): React.JSX.Element {
  return (
    <main className={PAGE_CLASS}>
      <div className="flex w-full max-w-md flex-col gap-3">
        <h1 className="text-foreground text-2xl font-semibold tracking-tight">
          Can&apos;t connect this app
        </h1>
        <p className="text-foreground text-sm leading-relaxed">
          This request has expired or can&apos;t be used. Nothing was shared. Go back to the app and
          try connecting again.
        </p>
        <Link href="/" className="text-foreground text-sm underline underline-offset-4">
          Go to Cybond
        </Link>
      </div>
    </main>
  )
}

export default async function ConsentPage(): Promise<React.JSX.Element> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) redirect('/login')

  const cookieStore = await cookies()
  const checked = await checkConsent({
    cookieValue: cookieStore.get(CONSENT_COOKIE)?.value,
    userId,
    key: consentKey(env.AUTH_SECRET),
    nowSeconds: nowSeconds(),
  })
  if (!checked.ok) return <ProblemView />
  // Nobody is asked to allow anything for an account the page cannot name.
  const signedInAs = await ownAccountName(userId)
  if (signedInAs === null) return <ProblemView />

  const { ticket, client } = checked
  const view = consentView(ticket, client, mayConnect(client.id, session.user.plan))
  const signInPath = switchAccountPath(ticket)

  // It takes no input: it ends whichever session this browser holds, and Next
  // seals the address it goes to. It drops the request with the session, and
  // authorize opens it again, with a new nonce, for whoever signs in. When the
  // direct Auth.js route signs out instead (this one failed, was slow or was
  // never tried), the cookie may stay: it is bound to this person and expires
  // in 10 minutes.
  async function switchAccount(): Promise<void> {
    'use server'
    const jar = await cookies()
    jar.set(CONSENT_COOKIE, '', { ...CONSENT_COOKIE_OPTIONS, maxAge: 0 })
    await signOut({ redirectTo: signInPath })
  }

  return (
    <main className={PAGE_CLASS}>
      <ConsentScreen
        {...view}
        signedInAs={signedInAs}
        switchAccount={switchAccount}
        switchAccountPath={signInPath}
      />
    </main>
  )
}
