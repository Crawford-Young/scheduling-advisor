// @vitest-environment node
import { startGoogleLink } from '@/auth'
import { googleSignInState, unlinkGoogleAccount } from '@/server/auth/google-link'
import { revalidatePath } from 'next/cache'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { auth, signOut } from '@/auth'
import { securityActor, settingUpActor } from '@/server/mfa/actor'
import {
  confirmAuthenticator,
  removeAuthenticator,
  startAuthenticator,
} from '@/server/mfa/authenticator'
import { signOutDevice, signOutEverywhere } from '@/server/mfa/devices'
import {
  finishPasskeyRegistration,
  removePasskey,
  startPasskeyRegistration,
} from '@/server/mfa/passkeys'
import { markRecoveryCodesSaved, replaceRecoveryCodes } from '@/server/mfa/statements'
import { sessionUserId } from '@/server/session-user'
import {
  addAuthenticator,
  addPasskey,
  deleteAuthenticator,
  deletePasskey,
  endDevice,
  endEveryDevice,
  linkGoogle,
  makeRecoveryCodes,
  markCodesSaved,
  startAddingAuthenticator,
  startAddingPasskey,
  unlinkGoogle,
} from './security'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/headers', () => ({
  headers: vi.fn(
    async () => new Headers({ 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Firefox/140.0' }),
  ),
}))
vi.mock('@/auth', () => ({ auth: vi.fn(), signOut: vi.fn(), startGoogleLink: vi.fn() }))
vi.mock('@/server/auth/google-link', () => ({
  googleSignInState: vi.fn(),
  unlinkGoogleAccount: vi.fn(),
}))
vi.mock('@/server/mfa/actor', () => ({ securityActor: vi.fn(), settingUpActor: vi.fn() }))
vi.mock('@/server/mfa/authenticator', () => ({
  confirmAuthenticator: vi.fn(),
  removeAuthenticator: vi.fn(),
  startAuthenticator: vi.fn(),
}))
vi.mock('@/server/mfa/devices', () => ({ signOutDevice: vi.fn(), signOutEverywhere: vi.fn() }))
vi.mock('@/server/mfa/passkeys', () => ({
  finishPasskeyRegistration: vi.fn(),
  removePasskey: vi.fn(),
  startPasskeyRegistration: vi.fn(),
}))
vi.mock('@/server/mfa/statements', () => ({
  markRecoveryCodesSaved: vi.fn(),
  replaceRecoveryCodes: vi.fn(),
}))
vi.mock('@/server/session-user', () => ({ sessionUserId: vi.fn() }))

const PAGE = '/settings/security'
const PASSKEY_ID = '6f1f4f3e-0c57-4c55-9f53-0c9d4d1f6a11'
const ANSWER = {
  id: 'YWJj',
  rawId: 'YWJj',
  type: 'public-key',
  clientExtensionResults: {},
  response: { clientDataJSON: 'YQ', attestationObject: 'Yg' },
}
const ADDED = { recoveryCodes: ['AAAA-BBBB'] }

beforeEach(() => {
  vi.resetAllMocks()
  for (const guard of [securityActor, settingUpActor]) {
    vi.mocked(guard).mockResolvedValue({
      id: 's1',
      user: { id: 'u1', email: 'a@example.com' },
    } as Awaited<ReturnType<typeof securityActor>>)
  }
  vi.mocked(sessionUserId).mockResolvedValue('u1')
})

describe('every change to how the account is signed in to', () => {
  const changes = [
    ['startAddingPasskey', () => startAddingPasskey(), settingUpActor],
    ['addPasskey', () => addPasskey(ANSWER), settingUpActor],
    ['deletePasskey', () => deletePasskey(PASSKEY_ID), securityActor],
    ['startAddingAuthenticator', () => startAddingAuthenticator(), settingUpActor],
    ['addAuthenticator', () => addAuthenticator('123456'), settingUpActor],
    ['deleteAuthenticator', () => deleteAuthenticator(), securityActor],
    ['makeRecoveryCodes', () => makeRecoveryCodes(), securityActor],
    ['linkGoogle', () => linkGoogle(), securityActor],
    ['unlinkGoogle', () => unlinkGoogle(), securityActor],
  ] as const

  it.each(changes)(
    '%s does nothing until the person has confirmed',
    async (_name, change, guard) => {
      for (const refusal of [{ confirm: '/login/verify' }, { error: 'Unauthorized' }]) {
        vi.mocked(guard).mockResolvedValueOnce(refusal)
        await expect(change()).resolves.toEqual(refusal)
      }
      expect(guard).toHaveBeenCalledWith(PAGE)
      // Only adding one is open to somebody a reset left without any.
      expect(guard === securityActor ? settingUpActor : securityActor).not.toHaveBeenCalled()
      for (const write of [
        startPasskeyRegistration,
        finishPasskeyRegistration,
        removePasskey,
        startAuthenticator,
        confirmAuthenticator,
        removeAuthenticator,
        replaceRecoveryCodes,
        startGoogleLink,
        unlinkGoogleAccount,
      ]) {
        expect(write).not.toHaveBeenCalled()
      }
    },
  )
})

describe('passkeys', () => {
  it('asks the device for a new one, until there are too many', async () => {
    const options = { challenge: 'abc' } as Awaited<ReturnType<typeof startPasskeyRegistration>>
    vi.mocked(startPasskeyRegistration).mockResolvedValueOnce(options).mockResolvedValueOnce(null)
    await expect(startAddingPasskey()).resolves.toEqual({ options })
    expect(startPasskeyRegistration).toHaveBeenCalledWith('u1', 'a@example.com')
    await expect(startAddingPasskey()).resolves.toEqual({
      error: 'You have as many passkeys as you can. Remove one first.',
    })
  })

  it('adds the one that answered, named after this device', async () => {
    vi.mocked(finishPasskeyRegistration).mockResolvedValue(ADDED)
    await expect(addPasskey(ANSWER)).resolves.toEqual(ADDED)
    expect(finishPasskeyRegistration).toHaveBeenCalledExactlyOnceWith(
      'u1',
      's1',
      ANSWER,
      'Firefox on Windows',
    )
    expect(revalidatePath).toHaveBeenCalledWith(PAGE)
  })

  it('adds nothing for a refused or malformed answer', async () => {
    vi.mocked(finishPasskeyRegistration).mockResolvedValue(null)
    const refused = { error: 'That passkey was not added. Try again.' }
    await expect(addPasskey(ANSWER)).resolves.toEqual(refused)
    await expect(addPasskey(null)).resolves.toEqual(refused)
    expect(finishPasskeyRegistration).toHaveBeenCalledTimes(1)
  })

  it('removes one of theirs', async () => {
    await expect(deletePasskey(PASSKEY_ID)).resolves.toEqual({ removed: true })
    expect(removePasskey).toHaveBeenCalledExactlyOnceWith('u1', PASSKEY_ID)
    await expect(deletePasskey('x')).resolves.toEqual({ error: 'Invalid passkey' })
    expect(removePasskey).toHaveBeenCalledTimes(1)
  })
})

describe('the authenticator app', () => {
  it('starts, confirms and removes', async () => {
    const setup = { secret: 'ABC', link: 'otpauth://totp/x', qr: { size: 1, path: 'M0 0h1v1h-1z' } }
    vi.mocked(startAuthenticator).mockResolvedValue(setup)
    await expect(startAddingAuthenticator()).resolves.toEqual(setup)
    expect(startAuthenticator).toHaveBeenCalledWith('u1', 'a@example.com')
    vi.mocked(confirmAuthenticator).mockResolvedValue(ADDED)
    await expect(addAuthenticator('123456')).resolves.toEqual(ADDED)
    expect(confirmAuthenticator).toHaveBeenCalledWith('u1', 's1', '123456')
    await expect(deleteAuthenticator()).resolves.toEqual({ removed: true })
    expect(removeAuthenticator).toHaveBeenCalledWith('u1')
    expect(revalidatePath).toHaveBeenCalledTimes(2)
  })

  it('refuses a wrong code, and one that is not a short text', async () => {
    vi.mocked(confirmAuthenticator).mockResolvedValue(null)
    const refused = { error: 'That code did not work. Type the newest one from the app.' }
    await expect(addAuthenticator('000000')).resolves.toEqual(refused)
    await expect(addAuthenticator({})).resolves.toEqual(refused)
    expect(confirmAuthenticator).toHaveBeenCalledTimes(1)
  })
})

describe('recovery codes', () => {
  it('makes new ones, but only for someone with a second step', async () => {
    vi.mocked(replaceRecoveryCodes).mockResolvedValueOnce(['A']).mockResolvedValueOnce(null)
    await expect(makeRecoveryCodes()).resolves.toEqual({ recoveryCodes: ['A'] })
    await expect(makeRecoveryCodes()).resolves.toEqual({
      error: 'Add a passkey or an authenticator app first.',
    })
  })
})

describe('saying the codes are saved', () => {
  it('needs only a sign-in, and says when those codes were replaced', async () => {
    vi.mocked(markRecoveryCodesSaved).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(markCodesSaved('AAAA-BBBB')).resolves.toEqual({ saved: true })
    expect(markRecoveryCodesSaved).toHaveBeenCalledWith('u1', 'AAAA-BBBB')
    await expect(markCodesSaved('AAAA-BBBB')).resolves.toEqual({ saved: false })
    expect(securityActor).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledWith(PAGE)
  })

  it('refuses a stranger, and anything that is not a short text', async () => {
    await expect(markCodesSaved({})).resolves.toEqual({ saved: false })
    vi.mocked(sessionUserId).mockResolvedValue({ error: 'Unauthorized' })
    await expect(markCodesSaved('AAAA-BBBB')).resolves.toEqual({ error: 'Unauthorized' })
    expect(markRecoveryCodesSaved).not.toHaveBeenCalled()
  })
})

describe('signed-in devices', () => {
  it('signs one of theirs out', async () => {
    await expect(endDevice('s2')).resolves.toEqual({ ended: true })
    expect(signOutDevice).toHaveBeenCalledExactlyOnceWith('u1', 's2')
    await expect(endDevice('')).resolves.toEqual({ error: 'Invalid device' })
    vi.mocked(sessionUserId).mockResolvedValue({ error: 'Unauthorized' })
    await expect(endDevice('s2')).resolves.toEqual({ error: 'Unauthorized' })
    expect(signOutDevice).toHaveBeenCalledTimes(1)
  })

  it('signs every one out, then this browser', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as Awaited<ReturnType<typeof auth>>)
    await endEveryDevice()
    expect(signOutEverywhere).toHaveBeenCalledExactlyOnceWith('u1')
    expect(signOut).toHaveBeenCalledOnce()
  })

  it('still clears the cookie of a browser that is signed out already', async () => {
    vi.mocked(auth).mockResolvedValue(null)
    await endEveryDevice()
    expect(signOutEverywhere).not.toHaveBeenCalled()
    expect(signOut).toHaveBeenCalledOnce()
  })
})

describe('Google as a sign-in', () => {
  beforeEach(() => {
    vi.mocked(securityActor).mockResolvedValue({ user: { id: 'ada' } } as never)
  })

  it('leaves for Google, to come back to this page', async () => {
    vi.mocked(googleSignInState).mockResolvedValue({ linked: false, held: null })
    await linkGoogle()
    expect(googleSignInState).toHaveBeenCalledExactlyOnceWith('ada')
    expect(startGoogleLink).toHaveBeenCalledExactlyOnceWith(PAGE)
  })

  it('takes only one', async () => {
    vi.mocked(startGoogleLink).mockClear()
    vi.mocked(googleSignInState).mockResolvedValue({ linked: true, held: null })
    expect(await linkGoogle()).toEqual({ error: 'You already sign in with Google.' })
    expect(startGoogleLink).not.toHaveBeenCalled()
  })

  it.each([
    [null, { unlinked: true }],
    ['email', { error: 'You need Google to sign in. You could not sign in with a code by email.' }],
    ['calendar', { error: 'Disconnect Google Calendar first.' }],
  ] as const)('unlinks, or says why not: %s', async (refusal, answer) => {
    vi.mocked(unlinkGoogleAccount).mockResolvedValue(refusal)
    expect(await unlinkGoogle()).toEqual(answer)
    expect(unlinkGoogleAccount).toHaveBeenLastCalledWith('ada')
  })
})
