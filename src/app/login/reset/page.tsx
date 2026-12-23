import type { Metadata } from 'next'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { openSession } from '@/auth'
import { ResetStep } from '@/components/login/reset-step'
import { StepPage } from '@/components/login/step-page'
import { DEFAULT_LOGIN_REDIRECT, LOGIN_PATH, SET_UP_PATH, VERIFY_PATH } from '@/lib/login-callback'
import { Button } from '@/lib/ui'
import { isReady, openResetOf, RESET_FINISH_DAYS, RESET_WAIT_HOURS } from '@/server/mfa/reset'
import { when, whenFrom } from '@/server/mfa/reset-emails'
import { addresseeOf, canReset } from '@/server/mfa/reset-notices'

export const metadata: Metadata = {
  title: 'Reset your second step | Cybond',
  robots: { index: false, follow: false },
}

const WHAT_GOES =
  'It removes your passkeys, authenticator app and recovery codes, signs every device out, turns off notifications, and disconnects your calendars and connected apps. Your events, goals and history stay.'

const FOUND_IT =
  'If you find your device or your codes first, sign in with them, and the reset is cancelled.'

/** After three cancels from devices (docs/agents/mfa.md), signing in cancels nothing. */
const FOUND_IT_LOCKED =
  'If you find your device or your codes first, cancel the reset with the link in the email we sent you. Signing in does not cancel this one.'

/**
 * For someone who lost their second step and their recovery codes
 * (docs/agents/mfa.md). Only a session that still owes that step gets here.
 */
export default async function ResetPage(): Promise<React.JSX.Element> {
  const { session, pending, mustSetUp } = await openSession()
  if (session === null) redirect(LOGIN_PATH)
  if (mustSetUp) redirect(SET_UP_PATH)
  if (!pending) redirect(DEFAULT_LOGIN_REDIRECT)
  if (!canReset(session)) redirect(VERIFY_PATH)
  const [reset, { email, timeZone }] = await Promise.all([
    openResetOf(session.user.id),
    addresseeOf(session.user.id),
  ])

  if (reset === null) {
    return (
      <ResetStep
        key="start"
        ready={false}
        title="Reset your second step"
        intro={`Start with a code we send to ${email}. Then there is a ${RESET_WAIT_HOURS}-hour wait, and we tell all your devices, so nobody else can do this without you knowing. ${WHAT_GOES}`}
      />
    )
  }
  if (isReady(reset)) {
    return (
      <ResetStep
        key="finish"
        ready
        title="Finish your reset"
        intro={`The wait is over. Finish by ${when(reset.lapsesAt, timeZone)} with a code we send to ${email}. ${WHAT_GOES}`}
      />
    )
  }
  return (
    <StepPage
      title="Your reset has started"
      intro={`Come back on ${whenFrom(reset.readyAt, timeZone)}. Sign in with Google and choose "Finish your reset". You then have ${RESET_FINISH_DAYS} days. ${reset.deviceCancelAllowed ? FOUND_IT : FOUND_IT_LOCKED}`}
    >
      <Button asChild variant="outline" className="min-h-11 w-full">
        <Link href={VERIFY_PATH}>Go back</Link>
      </Button>
    </StepPage>
  )
}
