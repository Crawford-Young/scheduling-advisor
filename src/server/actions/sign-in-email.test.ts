// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openEmailSession } from '@/auth'
import { issueSignInCode, spendSignInCode, withdrawSignInCode } from '@/server/auth/sign-in-code'
import {
  openSignInTicket,
  sealSignInTicket,
  SIGN_IN_COOKIE,
  SIGNED_IN_MARK,
} from '@/server/auth/sign-in-code-cookie'
import { emailIsOn, sendEmail } from '@/server/email/send'
import { codeLimit, signInEmailLimit } from '@/server/mfa/limits'
import { askForSignInCode, sendSignInCodeAgain, signInWithEmailedCode } from './sign-in-email'

const { error, jar, writes } = vi.hoisted(() => ({
  error: vi.fn(),
  jar: new Map<string, string>(),
  writes: [] as { readonly value: string; readonly maxAge: number }[],
}))
vi.mock('server-only', () => ({}))
vi.mock('@/env', () => ({ env: { AUTH_SECRET: 'x'.repeat(43) } }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string, { maxAge }: { readonly maxAge: number }) => {
      jar.set(name, value)
      writes.push({ value, maxAge })
    },
  }),
}))
vi.mock('@/lib/logger', () => ({ logger: { error } }))
vi.mock('@/auth', () => ({ openEmailSession: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: {} }))
vi.mock('@/server/email/send', () => ({ emailIsOn: vi.fn(), sendEmail: vi.fn() }))
vi.mock('@/server/mfa/limits', () => ({ codeLimit: vi.fn(), signInEmailLimit: vi.fn() }))
vi.mock('@/server/auth/sign-in-code', () => ({
  issueSignInCode: vi.fn(),
  spendSignInCode: vi.fn(),
  withdrawSignInCode: vi.fn(),
}))

const OLD = '11111111-1111-4111-8111-111111111111'
const NEW = '22222222-2222-4222-8222-222222222222'
const ADA = 'ada@example.com'
const NOT_SENT = { error: 'The email could not be sent. Try again in a few minutes.' }
const TOO_MANY = { error: 'Too many tries. Wait a while and try again.' }
const DOWN = { error: 'Service unavailable, try again' }
const WRONG = { error: 'That code did not work. Type the newest one, or ask for another.' }
const ENDED = { error: 'That code has ended. Ask for a new one.', ended: true }

const seconds = (): number => Math.floor(Date.now() / 1000)
const ticket = (): ReturnType<typeof openSignInTicket> =>
  openSignInTicket(jar.get(SIGN_IN_COOKIE), seconds())
const holdTicket = (returnTo = '/goals'): void => {
  jar.set(SIGN_IN_COOKIE, sealSignInTicket({ id: OLD, email: ADA, returnTo }, seconds()))
}

beforeEach(() => {
  vi.resetAllMocks()
  jar.clear()
  writes.length = 0
  vi.mocked(emailIsOn).mockReturnValue(true)
  vi.mocked(sendEmail).mockResolvedValue(true)
  vi.mocked(signInEmailLimit).mockResolvedValue('ok')
  vi.mocked(codeLimit).mockResolvedValue('ok')
  vi.mocked(issueSignInCode).mockResolvedValue({ id: NEW, code: '123456' })
  vi.mocked(spendSignInCode).mockResolvedValue(true)
  vi.mocked(openEmailSession).mockResolvedValue(true)
})

describe('askForSignInCode', () => {
  it('emails a code and remembers what this browser asked for', async () => {
    await expect(askForSignInCode(' Ada@Example.com ', '/goals')).resolves.toEqual({ done: true })
    expect(signInEmailLimit).toHaveBeenCalledExactlyOnceWith(ADA)
    expect(vi.mocked(sendEmail).mock.calls[0]?.[0]).toMatchObject({ to: ADA })
    expect(ticket()).toMatchObject({ id: NEW, email: ADA, returnTo: '/goals' })
    expect(withdrawSignInCode).not.toHaveBeenCalled()
  })

  it.each(['//evil.example', '/api/auth/signout', 7, undefined])(
    'goes to the home page instead of %s',
    async (callbackUrl) => {
      await askForSignInCode(ADA, callbackUrl as string)
      expect(ticket()?.returnTo).toBe('/')
    },
  )

  it.each(['', 'ada', undefined])('asks for an address instead of %s', async (typed) => {
    await expect(askForSignInCode(typed as string, '/')).resolves.toEqual({
      error: 'Type your email address, like name@example.com.',
    })
    expect(signInEmailLimit).not.toHaveBeenCalled()
  })

  it('sends nothing while email is off', async () => {
    vi.mocked(emailIsOn).mockReturnValue(false)
    await expect(askForSignInCode(ADA, '/')).resolves.toEqual(NOT_SENT)
    expect(issueSignInCode).not.toHaveBeenCalled()
  })

  it.each([
    ['limited', TOO_MANY],
    ['unavailable', DOWN],
  ] as const)('sends nothing when the limiter says %s', async (outcome, answer) => {
    vi.mocked(signInEmailLimit).mockResolvedValue(outcome)
    await expect(askForSignInCode(ADA, '/')).resolves.toEqual(answer)
    expect(issueSignInCode).not.toHaveBeenCalled()
  })

  it('takes the code back when the email was not taken', async () => {
    vi.mocked(sendEmail).mockResolvedValue(false)
    await expect(askForSignInCode(ADA, '/')).resolves.toEqual(NOT_SENT)
    expect(withdrawSignInCode).toHaveBeenCalledExactlyOnceWith(NEW)
    expect(writes).toEqual([])
  })
})

describe('sendSignInCodeAgain', () => {
  it('sends to the same address, and ends the earlier code', async () => {
    holdTicket()
    await expect(sendSignInCodeAgain()).resolves.toEqual({ done: true })
    expect(signInEmailLimit).toHaveBeenCalledExactlyOnceWith(ADA)
    expect(ticket()).toMatchObject({ id: NEW, email: ADA, returnTo: '/goals' })
    expect(withdrawSignInCode).toHaveBeenCalledExactlyOnceWith(OLD)
  })

  it('keeps the earlier code when the new one was not sent', async () => {
    holdTicket()
    vi.mocked(sendEmail).mockResolvedValue(false)
    await expect(sendSignInCodeAgain()).resolves.toEqual(NOT_SENT)
    expect(withdrawSignInCode).toHaveBeenCalledExactlyOnceWith(NEW)
    expect(ticket()?.id).toBe(OLD)
  })

  it('says it was sent even when the earlier code could not be ended', async () => {
    holdTicket()
    vi.mocked(withdrawSignInCode).mockRejectedValue(new Error(ADA))
    await expect(sendSignInCodeAgain()).resolves.toEqual({ done: true })
    expect(ticket()?.id).toBe(NEW)
    expect(error).toHaveBeenCalledOnce()
    expect(JSON.stringify(error.mock.calls)).not.toContain(ADA)
  })

  it('needs a browser that asked', async () => {
    await expect(sendSignInCodeAgain()).resolves.toEqual(ENDED)
    expect(signInEmailLimit).not.toHaveBeenCalled()
  })
})

describe('signInWithEmailedCode', () => {
  it('signs in, ends the ticket, and says where to go', async () => {
    holdTicket()
    await expect(signInWithEmailedCode('123 456')).resolves.toEqual({ done: true, to: '/goals' })
    expect(codeLimit).toHaveBeenCalledExactlyOnceWith('sign-in', OLD)
    expect(vi.mocked(spendSignInCode).mock.calls[0]?.[0]).toMatchObject({ id: OLD, email: ADA })
    expect(openEmailSession).toHaveBeenCalledExactlyOnceWith(ADA)
    expect(writes).toEqual([{ value: SIGNED_IN_MARK, maxAge: 30 }])
    expect(ticket()).toBeNull()
  })

  it('checks the way back again', async () => {
    holdTicket('//evil.example')
    await expect(signInWithEmailedCode('123456')).resolves.toEqual({ done: true, to: '/' })
  })

  it('accepts nothing while email is off', async () => {
    holdTicket()
    vi.mocked(emailIsOn).mockReturnValue(false)
    await expect(signInWithEmailedCode('123456')).resolves.toEqual(DOWN)
    expect(spendSignInCode).not.toHaveBeenCalled()
  })

  it('needs a browser that asked', async () => {
    await expect(signInWithEmailedCode('123456')).resolves.toEqual(ENDED)
    expect(codeLimit).not.toHaveBeenCalled()
  })

  it.each([
    ['limited', TOO_MANY],
    ['unavailable', DOWN],
  ] as const)('looks at no code when the limiter says %s', async (outcome, answer) => {
    holdTicket()
    vi.mocked(codeLimit).mockResolvedValue(outcome)
    await expect(signInWithEmailedCode('123456')).resolves.toEqual(answer)
    expect(spendSignInCode).not.toHaveBeenCalled()
  })

  it.each([undefined, '1'.repeat(65)])('refuses %s, counted as a try', async (typed) => {
    holdTicket()
    await expect(signInWithEmailedCode(typed as string)).resolves.toEqual(WRONG)
    expect(codeLimit).toHaveBeenCalledOnce()
    expect(spendSignInCode).not.toHaveBeenCalled()
  })

  it('opens nothing for a wrong or old code', async () => {
    holdTicket()
    vi.mocked(spendSignInCode).mockResolvedValue(false)
    await expect(signInWithEmailedCode('000000')).resolves.toEqual(WRONG)
    expect(openEmailSession).not.toHaveBeenCalled()
    expect(ticket()?.id).toBe(OLD)
  })

  it('sends an account that signs in with Google there', async () => {
    holdTicket()
    vi.mocked(openEmailSession).mockResolvedValue(false)
    await expect(signInWithEmailedCode('123456')).resolves.toEqual({
      error: 'This address belongs to an account that signs in with Google. Continue with Google.',
      google: true,
    })
    expect(writes).toEqual([])
  })

  it('asks for another code when the sign-in itself failed', async () => {
    holdTicket()
    vi.mocked(openEmailSession).mockRejectedValue(new Error('down'))
    await expect(signInWithEmailedCode('123456')).resolves.toEqual({
      error: 'We could not sign you in. Ask for another code and try again.',
    })
    expect(ticket()?.id).toBe(OLD)
  })
})
