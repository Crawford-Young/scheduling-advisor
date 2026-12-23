import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/browser'

// Browser only: the device's half of a passkey (docs/agents/mfa.md).

/** Why the device gave no passkey, said to the person. */
export interface NoPasskey {
  readonly error: string
}

interface PasskeyUsed {
  readonly answer: AuthenticationResponseJSON
}

interface PasskeyMade {
  readonly answer: RegistrationResponseJSON
}

const NOT_GIVEN = 'No passkey was used. Try again when you are ready.'
const NOT_ADDED = 'No passkey was added. Try again when you are ready.'
const UNSUPPORTED = "This browser can't use passkeys. Try another browser, or another way in."
const ALREADY_HERE = 'This device already has a passkey for your account.'

/**
 * The browser says little about why, on purpose: closing the prompt, waiting
 * too long and having no passkey all read the same (`NotAllowedError`).
 */
function reason(error: unknown, otherwise: string): NoPasskey {
  const already = error instanceof Error && error.name === 'InvalidStateError'
  return { error: already ? ALREADY_HERE : otherwise }
}

export async function answerWithPasskey(
  optionsJSON: PublicKeyCredentialRequestOptionsJSON,
): Promise<PasskeyUsed | NoPasskey> {
  if (!browserSupportsWebAuthn()) return { error: UNSUPPORTED }
  try {
    return { answer: await startAuthentication({ optionsJSON }) }
  } catch (error) {
    return reason(error, NOT_GIVEN)
  }
}

export async function makePasskey(
  optionsJSON: PublicKeyCredentialCreationOptionsJSON,
): Promise<PasskeyMade | NoPasskey> {
  if (!browserSupportsWebAuthn()) return { error: UNSUPPORTED }
  try {
    return { answer: await startRegistration({ optionsJSON }) }
  } catch (error) {
    return reason(error, NOT_ADDED)
  }
}
