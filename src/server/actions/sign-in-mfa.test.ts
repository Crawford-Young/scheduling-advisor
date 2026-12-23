// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openPasskeySession, openSession } from '@/auth'
import { acceptAuthenticatorCode } from '@/server/mfa/authenticator'
import { codeLimit, passkeyLimit } from '@/server/mfa/limits'
import {
  finishPasskeyCheck,
  finishPasskeySignIn,
  startPasskeyCheck,
  startPasskeySignIn,
} from '@/server/mfa/passkeys'
import { cancelBySigningIn } from '@/server/mfa/reset'
import { tellCancelled } from '@/server/mfa/reset-notices'
import { spendRecoveryCode } from '@/server/mfa/statements'
import {
  askForMyPasskey,
  askForPasskey,
  passWithCode,
  passWithPasskey,
  passWithRecoveryCode,
  signInWithPasskey,
} from './sign-in-mfa'

vi.mock('@/auth', () => ({ openSession: vi.fn(), openPasskeySession: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: {} }))
const { later, error } = vi.hoisted(() => ({
  later: [] as (() => Promise<void>)[],
  error: vi.fn(),
}))
vi.mock('next/server', () => ({ after: (run: () => Promise<void>) => void later.push(run) }))
vi.mock('@/lib/logger', () => ({ logger: { error } }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'user-agent': 'Windows NT 10.0 Chrome/140' }),
}))
vi.mock('@/server/mfa/reset', () => ({ cancelBySigningIn: vi.fn() }))
vi.mock('@/server/mfa/reset-notices', () => ({ tellCancelled: vi.fn() }))
vi.mock('@/server/mfa/authenticator', () => ({ acceptAuthenticatorCode: vi.fn() }))
vi.mock('@/server/mfa/limits', () => ({ codeLimit: vi.fn(), passkeyLimit: vi.fn() }))
vi.mock('@/server/mfa/passkeys', () => ({
  finishPasskeyCheck: vi.fn(),
  finishPasskeySignIn: vi.fn(),
  startPasskeyCheck: vi.fn(),
  startPasskeySignIn: vi.fn(),
}))
vi.mock('@/server/mfa/statements', () => ({ spendRecoveryCode: vi.fn() }))

const OPTIONS = { challenge: 'abc' }
const OWNER = { userId: 'u7', passkeyId: 'p1' }
const ANSWER = {
  id: 'YWJj',
  rawId: 'YWJj',
  type: 'public-key',
  clientExtensionResults: {},
  response: { clientDataJSON: 'YQ', authenticatorData: 'Yg', signature: 'Yw' },
}
const TOO_MANY = { error: 'Too many tries. Wait a few minutes and try again.' }
const DOWN = { error: 'Service unavailable, try again' }
const SIGNED_OUT = { error: 'Your sign-in ended. Sign in again.', ended: true }
const PASSKEY_REFUSED = {
  error:
    'That passkey did not work. It may have been removed from your account, so try another way in.',
}

const signedOut = (): void => {
  vi.mocked(openSession).mockResolvedValue({ session: null, pending: false, mustSetUp: false })
}

const runLater = async (): Promise<void> => {
  await Promise.all(later.splice(0).map((run) => run()))
}

beforeEach(() => {
  vi.resetAllMocks()
  later.length = 0
  // The second step is still to pass: exactly who these actions are for.
  vi.mocked(openSession).mockResolvedValue({
    session: { id: 's1', user: { id: 'u1' } },
    pending: true,
    mustSetUp: false,
  } as Awaited<ReturnType<typeof openSession>>)
  vi.mocked(passkeyLimit).mockResolvedValue('ok')
  vi.mocked(codeLimit).mockResolvedValue('ok')
  vi.mocked(cancelBySigningIn).mockResolvedValue(null)
  vi.mocked(startPasskeySignIn).mockResolvedValue(OPTIONS)
  vi.mocked(startPasskeyCheck).mockResolvedValue(OPTIONS)
})

describe('signing in with a passkey', () => {
  it('asks for any passkey, then signs in the owner of the one that answered', async () => {
    signedOut()
    await expect(askForPasskey()).resolves.toEqual({ options: OPTIONS })
    vi.mocked(finishPasskeySignIn).mockResolvedValue(OWNER)
    vi.mocked(openPasskeySession).mockResolvedValue(true)
    await expect(signInWithPasskey(ANSWER)).resolves.toEqual({ passed: true })
    expect(openPasskeySession).toHaveBeenCalledExactlyOnceWith(OWNER)
  })

  it('refuses when the passkey was removed before the session opened', async () => {
    vi.mocked(finishPasskeySignIn).mockResolvedValue(OWNER)
    vi.mocked(openPasskeySession).mockResolvedValue(false)
    await expect(signInWithPasskey(ANSWER)).resolves.toHaveProperty('error')
  })

  it('opens nothing for a refused or malformed answer', async () => {
    vi.mocked(finishPasskeySignIn).mockResolvedValue(null)
    await expect(signInWithPasskey(ANSWER)).resolves.toEqual(PASSKEY_REFUSED)
    vi.mocked(finishPasskeySignIn).mockClear()
    await expect(signInWithPasskey({ id: 1 })).resolves.toEqual(PASSKEY_REFUSED)
    expect(finishPasskeySignIn).not.toHaveBeenCalled()
    expect(openPasskeySession).not.toHaveBeenCalled()
  })

  it('stops at the limit before it does anything', async () => {
    vi.mocked(passkeyLimit).mockResolvedValue('limited')
    await expect(askForPasskey()).resolves.toEqual(TOO_MANY)
    await expect(signInWithPasskey(ANSWER)).resolves.toEqual(TOO_MANY)
    expect(startPasskeySignIn).not.toHaveBeenCalled()
    expect(finishPasskeySignIn).not.toHaveBeenCalled()
  })
})

describe('passing the second step with a passkey', () => {
  it('asks for one of their own and passes this session', async () => {
    await expect(askForMyPasskey()).resolves.toEqual({ options: OPTIONS })
    expect(startPasskeyCheck).toHaveBeenCalledExactlyOnceWith('u1')
    vi.mocked(finishPasskeyCheck).mockResolvedValue(true)
    await expect(passWithPasskey(ANSWER)).resolves.toEqual({ passed: true })
    expect(finishPasskeyCheck).toHaveBeenCalledExactlyOnceWith('u1', 's1', ANSWER)
  })

  it('refuses when they have none, or the answer is wrong or malformed', async () => {
    vi.mocked(startPasskeyCheck).mockResolvedValue(null)
    await expect(askForMyPasskey()).resolves.toEqual(PASSKEY_REFUSED)
    vi.mocked(finishPasskeyCheck).mockResolvedValue(false)
    await expect(passWithPasskey(ANSWER)).resolves.toEqual(PASSKEY_REFUSED)
    await expect(passWithPasskey('nope')).resolves.toEqual(PASSKEY_REFUSED)
    expect(finishPasskeyCheck).toHaveBeenCalledTimes(1)
  })

  it('needs an open session, and stops at the limit', async () => {
    vi.mocked(passkeyLimit).mockResolvedValue('limited')
    await expect(askForMyPasskey()).resolves.toEqual(TOO_MANY)
    await expect(passWithPasskey(ANSWER)).resolves.toEqual(TOO_MANY)
    signedOut()
    await expect(askForMyPasskey()).resolves.toEqual(SIGNED_OUT)
    await expect(passWithPasskey(ANSWER)).resolves.toEqual(SIGNED_OUT)
    expect(finishPasskeyCheck).not.toHaveBeenCalled()
  })
})

describe.each([
  {
    kind: 'authenticator' as const,
    pass: passWithCode,
    accept: vi.mocked(acceptAuthenticatorCode),
    refused: { error: 'That code did not work. Type the newest one from the app.' },
  },
  {
    kind: 'recovery' as const,
    pass: passWithRecoveryCode,
    accept: vi.mocked(spendRecoveryCode),
    refused: { error: 'That recovery code did not work. Each one works once.' },
  },
])('passing the second step with a typed $kind code', ({ kind, pass, accept, refused }) => {
  it('passes this session', async () => {
    accept.mockResolvedValue(true)
    await expect(pass('123456')).resolves.toEqual({ passed: true })
    expect(codeLimit).toHaveBeenCalledExactlyOnceWith(kind, 'u1')
    expect(accept).toHaveBeenCalledExactlyOnceWith('u1', 's1', '123456')
  })

  it('refuses a wrong one, and one that is not a short text, each costing a try', async () => {
    accept.mockResolvedValue(false)
    await expect(pass('000000')).resolves.toEqual(refused)
    await expect(pass(123456)).resolves.toEqual(refused)
    await expect(pass('1'.repeat(65))).resolves.toEqual(refused)
    expect(accept).toHaveBeenCalledTimes(1)
    expect(codeLimit).toHaveBeenCalledTimes(3)
  })

  it('checks no code past the limit, with the limiter down, or signed out', async () => {
    vi.mocked(codeLimit).mockResolvedValueOnce('limited')
    await expect(pass('123456')).resolves.toEqual(TOO_MANY)
    vi.mocked(codeLimit).mockResolvedValueOnce('unavailable')
    await expect(pass('123456')).resolves.toEqual(DOWN)
    signedOut()
    await expect(pass('123456')).resolves.toEqual(SIGNED_OUT)
    expect(accept).not.toHaveBeenCalled()
  })
})

describe('a reset running against whoever signs in', () => {
  const ways = [
    ['a passkey alone', () => signInWithPasskey(ANSWER), 'u7'],
    ['a passkey', () => passWithPasskey(ANSWER), 'u1'],
    ['a code', () => passWithCode('123456'), 'u1'],
    ['a recovery code', () => passWithRecoveryCode('abcd'), 'u1'],
  ] as const
  const works = (passed: boolean): void => {
    vi.mocked(finishPasskeySignIn).mockResolvedValue(passed ? OWNER : null)
    vi.mocked(openPasskeySession).mockResolvedValue(passed)
    vi.mocked(finishPasskeyCheck).mockResolvedValue(passed)
    vi.mocked(acceptAuthenticatorCode).mockResolvedValue(passed)
    vi.mocked(spendRecoveryCode).mockResolvedValue(passed)
  }

  it.each(ways)('stops, and they are told, after %s', async (_way, signIn, userId) => {
    works(true)
    vi.mocked(cancelBySigningIn).mockResolvedValue('r1')
    await expect(signIn()).resolves.toEqual({ passed: true })
    expect(cancelBySigningIn).toHaveBeenCalledExactlyOnceWith(userId)
    // The email goes out after the answer, so it holds nobody up.
    expect(tellCancelled).not.toHaveBeenCalled()
    await runLater()
    expect(tellCancelled).toHaveBeenCalledExactlyOnceWith(userId, 'r1', {
      device: 'Chrome on Windows',
      signingIn: true,
    })
  })

  it.each(ways)('goes on after a wrong try with %s', async (_way, signIn) => {
    works(false)
    await expect(signIn()).resolves.toHaveProperty('error')
    expect(cancelBySigningIn).not.toHaveBeenCalled()
  })

  it('goes on when someone already in only confirms who they are', async () => {
    works(true)
    vi.mocked(openSession).mockResolvedValue({
      session: { id: 's1', user: { id: 'u1' } },
      pending: false,
      mustSetUp: false,
    } as Awaited<ReturnType<typeof openSession>>)
    await passWithCode('123456')
    await passWithPasskey(ANSWER)
    expect(cancelBySigningIn).not.toHaveBeenCalled()
  })

  it('says nothing when there is none, and never keeps them out', async () => {
    works(true)
    await passWithCode('123456')
    expect(later).toHaveLength(0)
    vi.mocked(cancelBySigningIn).mockRejectedValue(new Error('db down'))
    await expect(passWithCode('123456')).resolves.toEqual({ passed: true })
    expect(error).toHaveBeenCalledOnce()
  })

  it('is cancelled all the same when nobody could be told', async () => {
    works(true)
    vi.mocked(cancelBySigningIn).mockResolvedValue('r1')
    vi.mocked(tellCancelled).mockRejectedValue(new Error('offline'))
    await expect(passWithCode('123456')).resolves.toEqual({ passed: true })
    await runLater()
    expect(error).toHaveBeenCalledExactlyOnceWith(
      { userId: 'u1', errorName: 'Error' },
      'A cancelled reset could not be told',
    )
  })
})
