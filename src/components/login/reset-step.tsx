'use client'
import { useId, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { focusOnMount } from '@/lib/focus-main'
import { LOGIN_PATH, RESET_PATH, VERIFY_PATH } from '@/lib/login-callback'
import { Button } from '@/lib/ui'
import { beginReset, completeReset, emailResetCode } from '@/server/actions/mfa-reset'
import { EmailedCode } from './emailed-code'
import { StepPage } from './step-page'

interface ResetStepProps {
  /** The wait is over, so the code finishes the reset instead of starting it. */
  readonly ready: boolean
  readonly title: string
  readonly intro: string
}

/**
 * The page that asks for the emailed code, to start a reset or to finish one.
 * A refusal reads the page again: the reset may have started, ended or become
 * ready in another tab, and then this one is about something else.
 */
export function ResetStep({ ready, title, intro }: ResetStepProps): React.JSX.Element {
  const [finished, setFinished] = useState(false)
  const router = useRouter()
  const outcomeId = useId()

  if (finished) {
    return (
      <StepPage
        title="Reset finished"
        intro={
          <span id={outcomeId}>
            Your second step was removed. Every device is signed out. Sign in again to set up a new
            one.
          </span>
        }
      >
        <Button asChild className="min-h-11 w-full">
          <a href={LOGIN_PATH} ref={focusOnMount} aria-describedby={outcomeId}>
            Sign in again
          </a>
        </Button>
      </StepPage>
    )
  }

  return (
    <StepPage title={title} intro={intro}>
      <EmailedCode
        send={emailResetCode}
        check={ready ? completeReset : beginReset}
        submitLabel={ready ? 'Finish the reset' : 'Start the reset'}
        destructive={ready}
        onAccepted={ready ? () => setFinished(true) : (leaveFor) => leaveFor(RESET_PATH)}
        onRefused={router.refresh}
      />
      <Button asChild variant="outline" className="min-h-11 w-full">
        <Link href={VERIFY_PATH}>Go back</Link>
      </Button>
    </StepPage>
  )
}
