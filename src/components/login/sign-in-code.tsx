'use client'
import { useState } from 'react'
import { focusOnMount } from '@/lib/focus-main'
import { sendSignInCodeAgain, signInWithEmailedCode } from '@/server/actions/sign-in-email'
import { EmailedCode, type Done } from './emailed-code'

interface SignInCodeProps {
  /** The sign-in page's address, to ask for a code from the start. */
  readonly startAgain: string
  /** What an account that signs in with Google gets instead of the code. */
  readonly google: React.ReactNode
}

interface SignedIn extends Done {
  readonly to: string
}

/** Takes the code this browser asked for on /login, and signs in with it. */
export function SignInCode({ startAgain, google }: SignInCodeProps): React.JSX.Element {
  const [useGoogle, setUseGoogle] = useState<string | null>(null)

  async function check(code: string): ReturnType<typeof signInWithEmailedCode> {
    const result = await signInWithEmailedCode(code)
    if ('google' in result) setUseGoogle(result.error)
    return result
  }

  if (useGoogle !== null) {
    return (
      <div className="flex w-full flex-col gap-4">
        <p ref={focusOnMount} tabIndex={-1} className="text-foreground text-sm outline-none">
          {useGoogle}
        </p>
        {google}
      </div>
    )
  }

  return (
    <EmailedCode<SignedIn>
      alreadyAsked
      send={sendSignInCodeAgain}
      check={check}
      submitLabel="Sign in"
      onAccepted={(leaveFor, { to }) => leaveFor(to)}
      endedLink={{ href: startAgain, label: 'Ask for a new code' }}
    />
  )
}
