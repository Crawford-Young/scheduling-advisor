// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openSession, type OpenRead } from '@/auth'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import type { OpenSession } from '@/server/auth/session'
import { mustConfirm, securityActor, settingUpActor, setUpOwes } from './actor'
import { FRESH_MS } from './state'

vi.mock('@/auth', () => ({ openSession: vi.fn() }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))

const ago = (ms: number): Date => new Date(Date.now() - ms)
const STALE = FRESH_MS + 1000
const RECENT = 1000

function session(over: Partial<OpenSession> = {}): OpenSession {
  return {
    id: 's1',
    startedAt: ago(RECENT),
    mfaPassedAt: null,
    emailPassedAt: null,
    byEmailCode: false,
    user: {
      id: 'u1',
      name: null,
      email: 'a@example.com',
      emailVerified: true,
      image: null,
      plan: null,
    },
    ...over,
  }
}

const read = (over: Partial<OpenRead>): void => {
  vi.mocked(openSession).mockResolvedValue({
    session: session(),
    pending: false,
    mustSetUp: false,
    ...over,
  })
}

beforeEach(() => {
  vi.mocked(checkRateLimit).mockReset().mockResolvedValue('ok')
  read({})
})

describe('securityActor', () => {
  it('is nobody when signed out, or with the second step still to pass', async () => {
    read({ session: null })
    await expect(securityActor('/settings/security')).resolves.toEqual({ error: 'Unauthorized' })
    read({ pending: true })
    await expect(securityActor('/settings/security')).resolves.toEqual({ error: 'Unauthorized' })
    expect(checkRateLimit).not.toHaveBeenCalled()
  })

  it('stops at the shared limit', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('limited')
    await expect(securityActor('/settings/security')).resolves.toEqual({
      error: 'Too many requests',
    })
  })

  it('lets a fresh sign-in through when there is no second step', async () => {
    await expect(securityActor('/settings/security')).resolves.toMatchObject({ id: 's1' })
  })

  it('goes by the second step, not the sign-in, once there is one', async () => {
    read({ session: session({ startedAt: ago(STALE), mfaPassedAt: ago(RECENT) }) })
    await expect(securityActor('/settings/security')).resolves.toMatchObject({ id: 's1' })
    read({ session: session({ mfaPassedAt: ago(STALE) }) })
    await expect(securityActor('/settings/security')).resolves.toEqual({
      confirm: '/login/verify?callbackUrl=%2Fsettings%2Fsecurity%3Fconfirmed%3D1',
    })
  })

  it('asks an old sign-in with no second step to confirm too', async () => {
    read({ session: session({ startedAt: ago(STALE) }) })
    await expect(securityActor('/settings/security')).resolves.toHaveProperty('confirm')
  })
})

describe('mustConfirm', () => {
  it.each([
    ['nobody, or a read that failed', null, true],
    ['no second step, however old the sign-in', session({ startedAt: ago(STALE) }), false],
    ['a second step just passed', session({ mfaPassedAt: ago(RECENT) }), false],
    ['a second step passed a while ago', session({ mfaPassedAt: ago(STALE) }), true],
  ])('%s', async (_name, value, expected) => {
    read({ session: value })
    await expect(mustConfirm()).resolves.toBe(expected)
  })

  it('asks a session whose second step is still to pass', async () => {
    read({ session: session({}), pending: true })
    await expect(mustConfirm()).resolves.toBe(true)
  })
})

describe('settingUpActor', () => {
  const PAGE = '/settings/security'

  it('lets in someone who has only a second step left to set up', async () => {
    const proved = session({ startedAt: ago(STALE), emailPassedAt: ago(RECENT) })
    read({ pending: true, mustSetUp: true, session: proved })
    await expect(settingUpActor(PAGE)).resolves.toMatchObject({ id: 's1' })
  })

  it('is nobody when signed out, or with a second step still to pass', async () => {
    read({ session: null })
    await expect(settingUpActor(PAGE)).resolves.toEqual({ error: 'Unauthorized' })
    read({ pending: true })
    await expect(settingUpActor(PAGE)).resolves.toEqual({ error: 'Unauthorized' })
  })

  it.each([
    ['an old sign-in', { startedAt: ago(STALE) }, 'sign-in'],
    ['an email not proved yet', {}, 'email'],
    ['an email proved a while ago', { emailPassedAt: ago(STALE) }, 'sign-in'],
  ])('sends %s back to the set-up page', async (_name, over, owes) => {
    read({ pending: true, mustSetUp: true, session: session(over) })
    await expect(settingUpActor(PAGE)).resolves.toEqual({ confirm: '/login/setup' })
    expect(setUpOwes(session(over))).toBe(owes)
  })

  it('stops at the shared limit on the set-up page too', async () => {
    read({ pending: true, mustSetUp: true, session: session({ emailPassedAt: ago(RECENT) }) })
    vi.mocked(checkRateLimit).mockResolvedValue('limited')
    await expect(settingUpActor(PAGE)).resolves.toEqual({ error: 'Too many requests' })
  })
})
