import type { Metadata } from 'next'
import { CancelReset } from '@/components/login/cancel-reset'
import { StepPage } from '@/components/login/step-page'

export const metadata: Metadata = {
  title: 'Cancel a reset | Cybond',
  robots: { index: false, follow: false },
}

/**
 * Where the warning email's link leads (docs/agents/mfa.md). Whoever holds the
 * link may cancel, signed in or not, so it says nothing about any account.
 */
export default function CancelResetPage(): React.JSX.Element {
  return (
    <StepPage
      title="Cancel the reset?"
      intro="Someone signed in to your account and asked to reset its second step. Cancelling keeps your passkeys, authenticator app and recovery codes as they are."
    >
      <CancelReset />
    </StepPage>
  )
}
