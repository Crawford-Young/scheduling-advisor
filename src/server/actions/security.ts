'use server'

import { auth, signOut, startGoogleLink } from '@/auth'
import { deviceLabel } from '@/lib/device-label'
import { UNLINK_REFUSALS } from '@/lib/google-link'
import { passkeyRegistrationSchema } from '@/lib/schemas/passkey'
import {
  confirmAuthenticator,
  removeAuthenticator,
  startAuthenticator,
  type AuthenticatorSetup,
} from '@/server/mfa/authenticator'
import { googleSignInState, unlinkGoogleAccount } from '@/server/auth/google-link'
import { securityActor, settingUpActor, type ConfirmFirst, type Refusal } from '@/server/mfa/actor'
import { signOutDevice, signOutEverywhere } from '@/server/mfa/devices'
import {
  finishPasskeyRegistration,
  removePasskey,
  startPasskeyRegistration,
} from '@/server/mfa/passkeys'
import { markRecoveryCodesSaved, replaceRecoveryCodes, type Added } from '@/server/mfa/statements'
import { sessionUserId } from '@/server/session-user'
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/server'
import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { z } from 'zod'

// Settings → Security (docs/agents/mfa.md). Whatever changes how the account
// is signed in to asks `securityActor`, which also wants a recent proof of who
// this is. Adding one asks `settingUpActor` instead, which also works from the
// set-up page a reset leads to. Signing a device out needs neither: it only
// ever takes access away.

const PAGE = '/settings/security'
const MAX_CODE_LENGTH = 64

type Answer<T> = T | Refusal | ConfirmFirst

const idSchema = z.string().min(1).max(255)
const codeSchema = z.string().max(MAX_CODE_LENGTH)

export async function startAddingPasskey(): Promise<
  Answer<{ readonly options: PublicKeyCredentialCreationOptionsJSON }>
> {
  const actor = await settingUpActor(PAGE)
  if (!('user' in actor)) return actor
  const options = await startPasskeyRegistration(actor.user.id, actor.user.email)
  return options === null
    ? { error: 'You have as many passkeys as you can. Remove one first.' }
    : { options }
}

export async function addPasskey(answer: unknown): Promise<Answer<Added>> {
  const actor = await settingUpActor(PAGE)
  if (!('user' in actor)) return actor
  const parsed = passkeyRegistrationSchema.safeParse(answer)
  const added = parsed.success
    ? await finishPasskeyRegistration(
        actor.user.id,
        actor.id,
        parsed.data,
        deviceLabel((await headers()).get('user-agent')),
      )
    : null
  if (added === null) return { error: 'That passkey was not added. Try again.' }
  revalidatePath(PAGE)
  return added
}

export async function deletePasskey(
  passkeyId: unknown,
): Promise<Answer<{ readonly removed: true }>> {
  const actor = await securityActor(PAGE)
  if (!('user' in actor)) return actor
  const id = z.uuid().safeParse(passkeyId)
  if (!id.success) return { error: 'Invalid passkey' }
  await removePasskey(actor.user.id, id.data)
  revalidatePath(PAGE)
  return { removed: true }
}

export async function startAddingAuthenticator(): Promise<Answer<AuthenticatorSetup>> {
  const actor = await settingUpActor(PAGE)
  if (!('user' in actor)) return actor
  return startAuthenticator(actor.user.id, actor.user.email)
}

export async function addAuthenticator(code: unknown): Promise<Answer<Added>> {
  const actor = await settingUpActor(PAGE)
  if (!('user' in actor)) return actor
  const typed = codeSchema.safeParse(code)
  const added = typed.success
    ? await confirmAuthenticator(actor.user.id, actor.id, typed.data)
    : null
  if (added === null) {
    return { error: 'That code did not work. Type the newest one from the app.' }
  }
  revalidatePath(PAGE)
  return added
}

export async function deleteAuthenticator(): Promise<Answer<{ readonly removed: true }>> {
  const actor = await securityActor(PAGE)
  if (!('user' in actor)) return actor
  await removeAuthenticator(actor.user.id)
  revalidatePath(PAGE)
  return { removed: true }
}

/** Ten new recovery codes. Every earlier one stops working. */
export async function makeRecoveryCodes(): Promise<
  Answer<{ readonly recoveryCodes: readonly string[] }>
> {
  const actor = await securityActor(PAGE)
  if (!('user' in actor)) return actor
  const recoveryCodes = await replaceRecoveryCodes(actor.user.id)
  if (recoveryCodes === null) {
    return { error: 'Add a passkey or an authenticator app first.' }
  }
  revalidatePath(PAGE)
  return { recoveryCodes }
}

interface CodesSaved {
  /** False when the codes were replaced since they were shown. */
  readonly saved: boolean
}

/** Notes that the codes on screen were saved. It opens nothing, so it asks for no recent proof. */
export async function markCodesSaved(shown: unknown): Promise<Refusal | CodesSaved> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const code = codeSchema.safeParse(shown)
  const saved = code.success && (await markRecoveryCodesSaved(userId, code.data))
  revalidatePath(PAGE)
  return { saved }
}

interface DeviceEnded {
  readonly ended: true
}

/** Signs one of this person's devices out, wherever it is. */
export async function endDevice(sessionId: unknown): Promise<Refusal | DeviceEnded> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const id = idSchema.safeParse(sessionId)
  if (!id.success) return { error: 'Invalid device' }
  await signOutDevice(userId, id.data)
  revalidatePath(PAGE)
  return { ended: true }
}

/** Signs every device out, this one too, then shows the sign-in page. */
export async function endEveryDevice(): Promise<never> {
  const session = await auth()
  if (session !== null) await signOutEverywhere(session.user.id)
  return signOut()
}

/** Leaves for Google to add it as a sign-in. What Google answers is held to in src/server/auth/google-link.ts. */
export async function linkGoogle(): Promise<Refusal | ConfirmFirst> {
  const actor = await securityActor(PAGE)
  if (!('user' in actor)) return actor
  const { linked } = await googleSignInState(actor.user.id)
  if (linked) return { error: 'You already sign in with Google.' }
  return startGoogleLink(PAGE)
}

/** Takes Google away as a sign-in. Nobody is signed out, and a connected calendar stays. */
export async function unlinkGoogle(): Promise<Answer<{ readonly unlinked: true }>> {
  const actor = await securityActor(PAGE)
  if (!('user' in actor)) return actor
  const refusal = await unlinkGoogleAccount(actor.user.id)
  if (refusal !== null) return { error: UNLINK_REFUSALS[refusal] }
  revalidatePath(PAGE)
  return { unlinked: true }
}
