'use client'
import { useRouter } from 'next/navigation'
import { setUpPath } from '@/lib/login-callback'
import { emailSetUpCode, proveSetUpEmail } from '@/server/actions/mfa-reset'
import { EmailedCode } from './emailed-code'

interface SetUpEmailProps {
  /** Where the set-up page leads once it is done. */
  readonly target: string
}

/** After a reset: the account's email first, then the set-up page as usual. */
export function SetUpEmail({ target }: SetUpEmailProps): React.JSX.Element {
  const router = useRouter()
  return (
    <EmailedCode
      send={emailSetUpCode}
      check={proveSetUpEmail}
      submitLabel="Continue"
      onAccepted={(leaveFor) => leaveFor(setUpPath(target))}
      onRefused={router.refresh}
    />
  )
}
