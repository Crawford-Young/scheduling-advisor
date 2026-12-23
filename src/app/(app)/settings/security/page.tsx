import type { Metadata } from 'next'
import { ViewTransition } from 'react'
import { openSession } from '@/auth'
import { BackLink } from '@/components/layout/back-link'
import { AuthenticatorSetup } from '@/components/security/authenticator-setup'
import { DeviceList } from '@/components/security/device-list'
import { GoogleSignIn } from '@/components/security/google-sign-in'
import { PasskeyList } from '@/components/security/passkey-list'
import { RecoveryCodes } from '@/components/security/recovery-codes'
import { BACK_TO_SETTINGS } from '@/lib/back-link'
import { googleLinkErrorMessage } from '@/lib/login-error'
import { StaggerReveal } from '@/lib/ui'
import { googleSignInState } from '@/server/auth/google-link'
import { redirectToLoginAt } from '@/server/login-redirect'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { signedInDevices } from '@/server/mfa/devices'
import { listPasskeys } from '@/server/mfa/passkeys'
import { recoveryCodesHeld } from '@/server/mfa/state'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { SettingsSection } from '../settings-section'

export const metadata: Metadata = { title: 'Security | Cybond' }

const STILL_SIGNED_IN =
  'Devices signed in now stay signed in. If you lost one, sign it out under Signed-in devices.'
const ONE_STEP_LEFT = `It is your only second step. Signing in will no longer ask for one, and your recovery codes stop working. ${STILL_SIGNED_IN}`
const MORE_LEFT = `You can no longer sign in with it. ${STILL_SIGNED_IN}`
const TURNS_ON =
  'Once you add a passkey or an app, signing in asks for it too. Your other devices ask for it the next time you use them.'
const ONLY_A_PASSKEY = 'Your passkey is your only second step. Add an app too, in case you lose it.'

interface SecurityPageProps {
  readonly searchParams: Promise<{ readonly error?: string | string[] }>
}

/**
 * How this person signs in, and where they are signed in (docs/agents/mfa.md).
 * It reads the session itself, not `auth()`, to know which device this is.
 */
export default async function SecurityPage({
  searchParams,
}: SecurityPageProps): Promise<React.JSX.Element> {
  const { session, pending } = await openSession()
  if (session === null || pending) redirectToLoginAt('/settings/security')
  const userId = session.user.id
  const [{ error }, google, passkeys, authenticator, codes, devices, timeZone] = await Promise.all([
    searchParams,
    googleSignInState(userId),
    listPasskeys(userId),
    authenticatorSince(userId),
    recoveryCodesHeld(userId),
    signedInDevices(userId),
    getViewerTimeZone(),
  ])
  const day = (date: Date): string =>
    date.toLocaleDateString('en-US', { timeZone, month: 'short', day: 'numeric', year: 'numeric' })
  const steps = passkeys.length + (authenticator === null ? 0 : 1)
  const removal = steps > 1 ? MORE_LEFT : ONE_STEP_LEFT

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <StaggerReveal className="mx-auto max-w-2xl space-y-6">
        <div>
          <BackLink href={BACK_TO_SETTINGS.href} label={BACK_TO_SETTINGS.label} />
        </div>
        <div className="space-y-1">
          <h1 className="text-foreground text-2xl font-bold tracking-tight">Security</h1>
          {steps === 0 && <p className="text-muted-foreground text-sm">{TURNS_ON}</p>}
        </div>
        {/* First, because the way back from Google ends at the top of the page. */}
        <SettingsSection
          id="google-sign-in"
          title="Google sign-in"
          description="Sign in with a Google account. This does not connect your calendar."
        >
          <GoogleSignIn
            linked={google.linked}
            held={google.held}
            email={session.user.email}
            notice={googleLinkErrorMessage(error)}
          />
        </SettingsSection>
        <SettingsSection
          id="passkeys"
          title="Passkeys"
          description="Sign in with your face, your finger or your device's PIN. Nothing else is asked."
        >
          <PasskeyList
            removal={removal}
            passkeys={passkeys.map(({ id, name, createdAt, lastUsedAt }) => ({
              id,
              name,
              detail: `Added ${day(createdAt)} · ${lastUsedAt === null ? 'Not used yet' : `Last used ${day(lastUsedAt)}`}`,
            }))}
          />
        </SettingsSection>
        <SettingsSection
          id="authenticator"
          title="Authenticator app"
          description="An app on your phone shows a code, asked for when you sign in without a passkey."
        >
          {passkeys.length === 1 && authenticator === null && (
            <p className="text-foreground mb-2 text-sm">{ONLY_A_PASSKEY}</p>
          )}
          <AuthenticatorSetup
            removal={removal}
            detail={authenticator === null ? null : `Set up ${day(authenticator)}`}
          />
        </SettingsSection>
        {steps > 0 && (
          <SettingsSection
            id="recovery-codes"
            title="Recovery codes"
            description="For when you have lost your device. Each works once."
          >
            <RecoveryCodes left={codes.left} saved={codes.saved} />
          </SettingsSection>
        )}
        <SettingsSection id="devices" title="Signed-in devices">
          <DeviceList
            devices={devices.map(({ id, label, signedInAt, passedAt }) => ({
              id,
              name: label ?? 'Unknown device',
              detail:
                steps > 0 && passedAt === null
                  ? `Signed in ${day(signedInAt)} · Waiting for its second step`
                  : `Signed in ${day(signedInAt)}`,
              current: id === session.id,
            }))}
          />
        </SettingsSection>
      </StaggerReveal>
    </ViewTransition>
  )
}
