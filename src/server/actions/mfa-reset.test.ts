// @vitest-environment node
import { sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openSession } from '@/auth'
import { revokeForgotten } from '@/server/connections/forget'
import { disconnectImport } from '@/server/google-import/manage'
import { securityActor } from '@/server/mfa/actor'
import { checkEmailCode, issueEmailCode } from '@/server/mfa/email-code'
import { cancelLinkLimit, codeLimit, emailLimit } from '@/server/mfa/limits'
import * as resets from '@/server/mfa/reset'
import * as notices from '@/server/mfa/reset-notices'
import { passEmail } from '@/server/mfa/statements'
import {
  beginReset,
  cancelMyReset,
  cancelResetByLink,
  completeReset,
  emailResetCode,
  emailSetUpCode,
  fetchMyReset,
  proveSetUpEmail,
} from './mfa-reset'

const { later, error } = vi.hoisted(() => ({
  later: [] as (() => Promise<void>)[],
  error: vi.fn(),
}))
vi.mock('next/server', () => ({ after: (run: () => Promise<void>) => void later.push(run) }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'user-agent': 'Windows NT 10.0 Chrome/140' }),
}))
vi.mock('@/auth', () => ({ openSession: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: {} }))
vi.mock('@/lib/logger', () => ({ logger: { error } }))
vi.mock('@/server/connections/forget', () => ({ revokeForgotten: vi.fn() }))
vi.mock('@/server/google-import/manage', () => ({ disconnectImport: vi.fn() }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/server/mfa/actor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/mfa/actor')>()),
  securityActor: vi.fn(),
}))
vi.mock('@/server/mfa/statements', () => ({ passEmail: vi.fn() }))
vi.mock('@/server/mfa/email-code', () => ({ checkEmailCode: vi.fn(), issueEmailCode: vi.fn() }))
vi.mock('@/server/mfa/limits', () => ({
  cancelLinkLimit: vi.fn(),
  codeLimit: vi.fn(),
  emailLimit: vi.fn(),
}))
vi.mock('@/server/mfa/reset', () => ({
  cancelFromDevice: vi.fn(),
  cancelWithToken: vi.fn(),
  dropUnstartedReset: vi.fn(),
  finishReset: vi.fn(),
  isReady: ({ readyAt }: { readonly readyAt: Date }) => readyAt <= new Date(),
  openResetOf: vi.fn(),
  prepareReset: vi.fn(),
  readyAfter: (start: Date) => start,
  resetNeedsGoogle: vi.fn(),
  startReset: vi.fn(),
}))
vi.mock('@/server/mfa/reset-notices', () => ({
  addresseeOf: vi.fn(),
  canReset: vi.fn(),
  pushReset: vi.fn(),
  sendCode: vi.fn(),
  tellCancelled: vi.fn(),
  tellFinished: vi.fn(),
  warnOfReset: vi.fn(),
}))

type Read = Awaited<ReturnType<typeof openSession>>

const TO = { email: 'ada@example.com', timeZone: 'UTC' }
const SESSION = {
  id: 's1',
  startedAt: new Date(),
  mfaPassedAt: null,
  emailPassedAt: null,
  byEmailCode: false,
  user: { id: 'ada', ...TO, emailVerified: true },
}
const HOUR = 3_600_000
const RESET = {
  id: 'r1',
  readyAt: new Date(Date.now() + HOUR),
  lapsesAt: new Date(Date.now() + HOUR + HOUR),
  deviceCancelAllowed: true,
}
const READY = { ...RESET, readyAt: new Date(Date.now() - HOUR) }
const SPENT = sql`select 1`
const SIGNED_OUT = { error: 'Your sign-in ended. Sign in again.', ended: true }
const NOT_SENT = { error: 'The email could not be sent. Try again in a few minutes.' }
const WRONG = { error: 'That code did not work. Type the newest one, or ask for another.' }
const TOO_MANY = { error: 'Too many tries. Wait a while and try again.' }
const DOWN = { error: 'Service unavailable, try again' }

const read = (over: object): void => {
  vi.mocked(openSession).mockResolvedValue({
    session: SESSION,
    pending: true,
    mustSetUp: false,
    ...over,
  } as unknown as Read)
}
const runLater = async (): Promise<void> => {
  await Promise.all(later.splice(0).map((run) => run()))
}

beforeEach(() => {
  vi.resetAllMocks()
  later.length = 0
  read({})
  vi.mocked(notices.canReset).mockReturnValue(true)
  for (const limit of [cancelLinkLimit, codeLimit, emailLimit]) {
    vi.mocked(limit).mockResolvedValue('ok')
  }
  vi.mocked(resets.openResetOf).mockResolvedValue(null)
  vi.mocked(issueEmailCode).mockResolvedValue({ id: 'c1', code: '123456' })
  vi.mocked(checkEmailCode).mockResolvedValue(SPENT)
  vi.mocked(notices.addresseeOf).mockResolvedValue(TO)
  vi.mocked(notices.sendCode).mockResolvedValue(true)
  vi.mocked(notices.warnOfReset).mockResolvedValue(true)
  vi.mocked(resets.prepareReset).mockResolvedValue('r1')
  vi.mocked(resets.startReset).mockResolvedValue(RESET)
  vi.mocked(resets.finishReset).mockResolvedValue({ id: 'r1', forgotten: [] })
})

describe('who may start or finish one', () => {
  it.each([
    ['nobody signed in', { session: null, pending: false }],
    ['someone already in', { pending: false }],
    ['someone with no second step left', { mustSetUp: true }],
  ])('is not %s', async (_who, over) => {
    read(over)
    await expect(emailResetCode()).resolves.toEqual(SIGNED_OUT)
    await expect(beginReset('123456')).resolves.toEqual(SIGNED_OUT)
    await expect(completeReset('123456')).resolves.toEqual(SIGNED_OUT)
    expect(codeLimit).not.toHaveBeenCalled()
    expect(issueEmailCode).not.toHaveBeenCalled()
  })
})

describe('the emailed code', () => {
  it.each([
    ['start one', null, 'reset-start'],
    ['finish the one whose wait is over', READY, 'reset-finish'],
  ] as const)('is to %s', async (_what, reset, purpose) => {
    vi.mocked(resets.openResetOf).mockResolvedValue(reset)
    await expect(emailResetCode()).resolves.toEqual({ done: true })
    expect(issueEmailCode).toHaveBeenCalledExactlyOnceWith({
      userId: 'ada',
      sessionId: 's1',
      purpose,
    })
    expect(notices.sendCode).toHaveBeenCalledExactlyOnceWith(TO.email, purpose, {
      id: 'c1',
      code: '123456',
    })
  })

  it('waits for the wait', async () => {
    vi.mocked(resets.openResetOf).mockResolvedValue(RESET)
    await expect(emailResetCode()).resolves.toEqual({ error: 'The wait is not over yet.' })
    expect(issueEmailCode).not.toHaveBeenCalled()
  })

  it('is not sent to an account that cannot be reset by email', async () => {
    vi.mocked(notices.canReset).mockReturnValue(false)
    await expect(emailResetCode()).resolves.toEqual(NOT_SENT)
    expect(emailLimit).not.toHaveBeenCalled()
  })

  it.each([
    ['limited', TOO_MANY],
    ['unavailable', DOWN],
  ] as const)('is not sent when the limiter says %s', async (outcome, answer) => {
    vi.mocked(emailLimit).mockResolvedValue(outcome)
    await expect(emailResetCode()).resolves.toEqual(answer)
    expect(issueEmailCode).not.toHaveBeenCalled()
  })

  it('says so when the provider refuses it', async () => {
    vi.mocked(notices.sendCode).mockResolvedValue(false)
    await expect(emailResetCode()).resolves.toEqual(NOT_SENT)
  })
})

describe.each([
  ['starting', beginReset, 'reset-start'],
  ['finishing', completeReset, 'reset-finish'],
] as const)('the code typed for %s', (_what, run, purpose) => {
  it('is counted before it is looked at', async () => {
    vi.mocked(codeLimit).mockResolvedValue('limited')
    await expect(run('123456')).resolves.toEqual(TOO_MANY)
    expect(codeLimit).toHaveBeenCalledExactlyOnceWith('email', 's1')
    expect(checkEmailCode).not.toHaveBeenCalled()
  })

  it('is checked for this session and this purpose', async () => {
    await run('123456')
    expect(checkEmailCode).toHaveBeenCalledExactlyOnceWith(
      { userId: 'ada', sessionId: 's1', purpose },
      '123456',
    )
  })

  it('changes nothing when it is wrong or not text', async () => {
    vi.mocked(checkEmailCode).mockResolvedValue(null)
    await expect(run('000000')).resolves.toEqual(WRONG)
    await expect(run({ a: 1 })).resolves.toEqual(WRONG)
    expect(checkEmailCode).toHaveBeenCalledOnce()
    expect(resets.prepareReset).not.toHaveBeenCalled()
    expect(resets.finishReset).not.toHaveBeenCalled()
  })
})

describe('the email asked for after a reset', () => {
  beforeEach(() => read({ mustSetUp: true }))

  it.each([
    ['nobody signed in', { session: null, pending: false, mustSetUp: false }],
    ['someone with a second step to pass', { mustSetUp: false }],
    ['someone who signed in a while ago', { session: { ...SESSION, startedAt: new Date(0) } }],
    ['someone who proved it already', { session: { ...SESSION, emailPassedAt: new Date() } }],
  ])('is not asked of %s', async (_who, over) => {
    read({ mustSetUp: true, ...over })
    await expect(emailSetUpCode()).resolves.toEqual(SIGNED_OUT)
    await expect(proveSetUpEmail('123456')).resolves.toEqual(SIGNED_OUT)
    expect(codeLimit).not.toHaveBeenCalled()
    expect(issueEmailCode).not.toHaveBeenCalled()
  })

  it('is asked with a code of its own', async () => {
    await expect(emailSetUpCode()).resolves.toEqual({ done: true })
    const asked = { userId: 'ada', sessionId: 's1', purpose: 'set-up' }
    expect(issueEmailCode).toHaveBeenCalledExactlyOnceWith(asked)
    vi.mocked(passEmail).mockResolvedValue(true)
    await expect(proveSetUpEmail('123456')).resolves.toEqual({ done: true })
    expect(checkEmailCode).toHaveBeenCalledExactlyOnceWith(asked, '123456')
    expect(passEmail).toHaveBeenCalledExactlyOnceWith(SPENT, 's1')
  })

  it('is not asked when it cannot be sent', async () => {
    vi.mocked(notices.canReset).mockReturnValue(false)
    await expect(emailSetUpCode()).resolves.toEqual(NOT_SENT)
    expect(emailLimit).not.toHaveBeenCalled()
  })

  it('is not proved by a code that is wrong or already spent', async () => {
    vi.mocked(checkEmailCode).mockResolvedValue(null)
    await expect(proveSetUpEmail('000000')).resolves.toEqual(WRONG)
    vi.mocked(checkEmailCode).mockResolvedValue(SPENT)
    vi.mocked(passEmail).mockResolvedValue(false)
    await expect(proveSetUpEmail('123456')).resolves.toEqual(WRONG)
  })
})

describe('starting', () => {
  it('starts the wait only after the warning is on its way', async () => {
    await expect(beginReset('123456')).resolves.toEqual({ done: true })
    const [, , token] = vi.mocked(resets.prepareReset).mock.calls[0]!
    expect(notices.warnOfReset).toHaveBeenCalledExactlyOnceWith(TO, 'r1', expect.any(Date), token)
    expect(vi.mocked(notices.warnOfReset).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(resets.startReset).mock.invocationCallOrder[0]!,
    )
    await runLater()
    expect(notices.pushReset).toHaveBeenCalledExactlyOnceWith('ada', RESET, 'UTC')
  })

  it('starts none when nobody could be warned', async () => {
    vi.mocked(notices.warnOfReset).mockResolvedValue(false)
    await expect(beginReset('123456')).resolves.toEqual(NOT_SENT)
    expect(resets.dropUnstartedReset).toHaveBeenCalledExactlyOnceWith('r1')
    expect(resets.startReset).not.toHaveBeenCalled()
    expect(later).toHaveLength(0)
  })

  it('warns of nothing when the code was spent, or one is running', async () => {
    vi.mocked(resets.prepareReset).mockResolvedValue(null)
    await expect(beginReset('123456')).resolves.toEqual(WRONG)
    expect(notices.warnOfReset).not.toHaveBeenCalled()
  })

  it('says so, and tells no phone, when its link already cancelled it', async () => {
    vi.mocked(resets.startReset).mockResolvedValue(null)
    await expect(beginReset('123456')).resolves.toEqual({
      error: 'This reset was cancelled with the link in the email.',
    })
    expect(later).toHaveLength(0)
  })
})

describe('finishing', () => {
  it('ends the grants, the imports, and says so by email', async () => {
    await expect(completeReset('123456')).resolves.toEqual({ done: true })
    await runLater()
    expect(revokeForgotten).toHaveBeenCalledExactlyOnceWith('ada', [])
    expect(disconnectImport).toHaveBeenCalledExactlyOnceWith('ada', 'keep', expect.any(Date))
    expect(notices.tellFinished).toHaveBeenCalledExactlyOnceWith(TO.email, 'r1')
  })

  it('does the rest when one of those fails', async () => {
    vi.mocked(revokeForgotten).mockRejectedValue(new Error('offline'))
    await completeReset('123456')
    await runLater()
    expect(notices.tellFinished).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalledExactlyOnceWith(
      { userId: 'ada', errorName: 'Error' },
      'A step after a reset failed',
    )
  })

  it('does nothing when there is none to finish', async () => {
    vi.mocked(resets.finishReset).mockResolvedValue(null)
    await expect(completeReset('123456')).resolves.toEqual(WRONG)
    expect(later).toHaveLength(0)
  })
})

describe('the notice on every page', () => {
  const PASSED = { session: { ...SESSION, mfaPassedAt: new Date() }, pending: false }

  it('says when it can be finished, and whether it can be cancelled here', async () => {
    read(PASSED)
    vi.mocked(resets.openResetOf).mockResolvedValue(RESET)
    await expect(fetchMyReset()).resolves.toEqual({
      readyAt: RESET.readyAt.toISOString(),
      lapsesAt: RESET.lapsesAt.toISOString(),
      cancelHere: true,
    })
  })

  it('is not there without one', async () => {
    read(PASSED)
    await expect(fetchMyReset()).resolves.toBeNull()
  })

  it.each([
    ['nobody', { session: null, pending: false }],
    ['someone who has not passed', {}],
    ['someone with no second step', { pending: false }],
  ])('is not for %s', async (_who, over) => {
    read(over)
    await expect(fetchMyReset()).resolves.toBeNull()
    expect(resets.openResetOf).not.toHaveBeenCalled()
  })
})

describe('cancelling from a device', () => {
  beforeEach(() => {
    vi.mocked(securityActor).mockResolvedValue(SESSION as never)
    vi.mocked(resets.cancelFromDevice).mockResolvedValue('r1')
  })

  it.each([[{ confirm: '/login/verify' }], [{ error: 'Unauthorized' }]])(
    'needs a second step passed a moment ago: %o',
    async (refusal) => {
      vi.mocked(securityActor).mockResolvedValue(refusal)
      await expect(cancelMyReset()).resolves.toEqual(refusal)
      expect(resets.cancelFromDevice).not.toHaveBeenCalled()
    },
  )

  it('cancels, and an email names the device', async () => {
    await expect(cancelMyReset()).resolves.toEqual({ done: true })
    expect(resets.cancelFromDevice).toHaveBeenCalledExactlyOnceWith('ada', 's1')
    await runLater()
    expect(notices.tellCancelled).toHaveBeenCalledExactlyOnceWith('ada', 'r1', {
      device: 'Chrome on Windows',
    })
  })

  it('says when there is nothing left to cancel', async () => {
    vi.mocked(resets.cancelFromDevice).mockResolvedValue(null)
    vi.mocked(resets.openResetOf).mockResolvedValue(null)
    await expect(cancelMyReset()).resolves.toEqual({
      error: 'That reset is already over: it was cancelled, finished or ran out.',
    })
  })

  it('points to the email when it cannot be done here', async () => {
    vi.mocked(resets.cancelFromDevice).mockResolvedValue(null)
    vi.mocked(resets.openResetOf).mockResolvedValue({ id: 'r1' } as never)
    await expect(cancelMyReset()).resolves.toEqual({
      error:
        'It could not be cancelled from here. Use the link in the email we sent you, or sign out and in again with your second step.',
    })
    expect(later).toHaveLength(0)
  })
})

describe('cancelling with the emailed link', () => {
  const DEAD = { error: 'This link no longer works. The reset was cancelled, finished or ran out.' }

  it('needs no session', async () => {
    vi.mocked(resets.cancelWithToken).mockResolvedValue({ id: 'r1', userId: 'ada' })
    await expect(cancelResetByLink('secret')).resolves.toEqual({ done: true })
    expect(openSession).not.toHaveBeenCalled()
    await runLater()
    expect(notices.tellCancelled).toHaveBeenCalledExactlyOnceWith('ada', 'r1', 'link')
  })

  it('refuses a dead link, and anything that is not one', async () => {
    vi.mocked(resets.cancelWithToken).mockResolvedValue(null)
    await expect(cancelResetByLink('secret')).resolves.toEqual(DEAD)
    await expect(cancelResetByLink(7)).resolves.toEqual(DEAD)
    expect(resets.cancelWithToken).toHaveBeenCalledOnce()
  })

  it('does not call a link dead when its secret went missing', async () => {
    await expect(cancelResetByLink('')).resolves.toEqual({
      error:
        'Part of this link is missing, so nothing was cancelled. Copy the whole link from the email.',
    })
    expect(resets.cancelWithToken).not.toHaveBeenCalled()
  })

  it('stops at the limit', async () => {
    vi.mocked(cancelLinkLimit).mockResolvedValue('limited')
    await expect(cancelResetByLink('secret')).resolves.toEqual(TOO_MANY)
  })
})

describe('a session an emailed code opened, on an account that signs in with Google', () => {
  const GOOGLE_FIRST = { error: 'Sign in with Google to do this.' }

  beforeEach(() => {
    vi.mocked(notices.canReset).mockReturnValue(true)
    vi.mocked(resets.openResetOf).mockResolvedValue(null)
    vi.mocked(resets.resetNeedsGoogle).mockResolvedValue(true)
  })

  it.each([
    ['ask for the code that starts a reset', () => emailResetCode(), {}],
    ['start one', () => beginReset('123456'), {}],
    ['finish one', () => completeReset('123456'), {}],
    ['ask for the code of the set-up page', () => emailSetUpCode(), { mustSetUp: true }],
    ['pass the set-up page', () => proveSetUpEmail('123456'), { mustSetUp: true }],
  ])('cannot %s, and uses up no try or email', async (_label, act, over) => {
    read(over)
    expect(await act()).toEqual(GOOGLE_FIRST)
    expect(resets.resetNeedsGoogle).toHaveBeenCalledExactlyOnceWith(SESSION)
    for (const untouched of [codeLimit, emailLimit, issueEmailCode, checkEmailCode]) {
      expect(untouched).not.toHaveBeenCalled()
    }
  })
})
