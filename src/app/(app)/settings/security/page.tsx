import type { Metadata } from 'next'
import { ViewTransition } from 'react'
import { openSession } from '@/auth'
import { BackLink } from '@/components/layout/back-link'
import { AuthenticatorSetup } from '@/components/security/authenticator-setup'
import { DeviceList } from '@/components/security/device-list'
import { PasskeyList } from '@/components/security/passkey-list'
import { RecoveryCodes } from '@/components/security/recovery-codes'
import { BACK_TO_SETTINGS } from '@/lib/back-link'
import { StaggerReveal } from '@/lib/ui'
import { redirectToLoginAt } from '@/server/login-redirect'
import { authenticatorSince } from '@/server/mfa/authenticator'
import { signedInDevices } from '@/server/mfa/devices'
import { listPasskeys } from '@/server/mfa/passkeys'
import { recoveryCodesLeft } from '@/server/mfa/state'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { SettingsSection } from '../settings-section'

export const metadata: Metadata = { title: 'Security | Cybond' }

const ONE_STEP_LEFT =
  'It is your only second step. Signing in will need just your Google account, and your recovery codes stop working.'
const MORE_LEFT = 'You can no longer sign in with it.'

/**
 * How this person signs in, and where they are signed in (docs/agents/mfa.md).
 * It reads the session itself, not `auth()`, to know which device this is.
 */
export default async function SecurityPage(): Promise<React.JSX.Element> {
  const { session, pending } = await openSession()
  if (session === null || pending) redirectToLoginAt('/settings/security')
  const userId = session.user.id
  const [passkeys, authenticator, codesLeft, devices, timeZone] = await Promise.all([
    listPasskeys(userId),
    authenticatorSince(userId),
    recoveryCodesLeft(userId),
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
        <h1 className="text-foreground text-2xl font-bold tracking-tight">Security</h1>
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
          description="An app on your phone shows a code, asked for after you sign in with Google."
        >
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
            <RecoveryCodes left={codesLeft} />
          </SettingsSection>
        )}
        <SettingsSection id="devices" title="Signed-in devices">
          <DeviceList
            devices={devices.map(({ id, label, signedInAt }) => ({
              id,
              name: label ?? 'Unknown device',
              detail: `Signed in ${day(signedInAt)}`,
              current: id === session.id,
            }))}
          />
        </SettingsSection>
      </StaggerReveal>
    </ViewTransition>
  )
}
