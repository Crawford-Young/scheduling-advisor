import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Auth.js config is built at import; capturing what NextAuth receives lets
// these tests drive the `events` handlers directly.
const { captured, mocks } = vi.hoisted(() => ({
  captured: {
    config: null as null | {
      events: Record<string, (msg: unknown) => unknown>
      callbacks: Record<string, (msg: unknown) => unknown>
    },
  },
  mocks: {
    grantCompIfListed: vi.fn(),
    compedEmails: new Set(['maya@example.com']),
    assignDefaultUsername: vi.fn(),
    syncGoogleAccount: vi.fn(),
    grantSignupPromotions: vi.fn(),
    healPromotionGrants: vi.fn(),
  },
}))

vi.mock('next-auth', () => ({
  default: (config: typeof captured.config) => {
    captured.config = config
    return { auth: vi.fn(), handlers: {}, signIn: vi.fn(), signOut: vi.fn() }
  },
}))
vi.mock('next-auth/providers/google', () => ({ default: () => ({ id: 'google' }) }))
vi.mock('@auth/drizzle-adapter', () => ({ DrizzleAdapter: () => ({ linkAccount: vi.fn() }) }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/env', () => ({
  env: { AUTH_GOOGLE_ID: 'id', AUTH_GOOGLE_SECRET: 'secret', COMPED_EMAILS: 'maya@example.com' },
}))
vi.mock('@/lib/google-account-sync', () => ({
  encryptAccountTokenFields: vi.fn(),
  syncGoogleAccount: mocks.syncGoogleAccount,
}))
vi.mock('@/server/default-username', () => ({ assignDefaultUsername: mocks.assignDefaultUsername }))
vi.mock('@/server/comped-accounts', () => ({
  grantCompIfListed: mocks.grantCompIfListed,
  parseCompedEmails: (raw: string) => (raw === 'maya@example.com' ? mocks.compedEmails : null),
}))
vi.mock('@/server/promotions', () => ({
  grantSignupPromotions: mocks.grantSignupPromotions,
  healPromotionGrants: mocks.healPromotionGrants,
}))

await import('@/auth')

function events(): Record<string, (msg: unknown) => unknown> {
  if (captured.config === null) throw new Error('NextAuth was not configured')
  return captured.config.events
}

function callbacks(): Record<string, (msg: unknown) => unknown> {
  if (captured.config === null) throw new Error('NextAuth was not configured')
  return captured.config.callbacks
}

describe('Auth.js callbacks.signIn', () => {
  beforeEach(() => vi.clearAllMocks())

  it('hands the email and the COMPED_EMAILS list to the comp, then allows the sign-in', async () => {
    await expect(callbacks().signIn!({ user: { email: 'Maya@example.com' } })).resolves.toBe(true)
    expect(mocks.grantCompIfListed).toHaveBeenCalledWith('Maya@example.com', mocks.compedEmails)
  })

  it('allows the sign-in only after the comp has finished', async () => {
    const order: string[] = []
    // The comp finishes a tick late, so a call that is not awaited shows.
    mocks.grantCompIfListed.mockImplementationOnce(async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      order.push('comp')
    })

    await callbacks().signIn!({ user: { email: 'maya@example.com' } })
    order.push('allowed')

    expect(order).toEqual(['comp', 'allowed'])
  })
})

describe('Auth.js events', () => {
  beforeEach(() => vi.clearAllMocks())

  it('createUser assigns a username, then grants the active signup deals', async () => {
    const order: string[] = []
    mocks.assignDefaultUsername.mockImplementation(async () => order.push('username'))
    mocks.grantSignupPromotions.mockImplementation(async () => order.push('promotions'))

    await events().createUser!({ user: { id: 'user-1', name: 'Maya' } })

    expect(mocks.assignDefaultUsername).toHaveBeenCalledWith('user-1', 'Maya')
    expect(mocks.grantSignupPromotions).toHaveBeenCalledWith('user-1')
    expect(order).toEqual(['username', 'promotions'])
  })

  it('createUser grants the comp at once, last, on the new account’s own email', async () => {
    const order: string[] = []
    // Each step finishes a tick late, so a step that is not awaited shows.
    const step = (name: string) => async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      order.push(name)
    }
    mocks.assignDefaultUsername.mockImplementationOnce(step('username'))
    mocks.grantSignupPromotions.mockImplementationOnce(step('promotions'))
    mocks.grantCompIfListed.mockImplementationOnce(step('comp'))

    await events().createUser!({
      user: { id: 'user-1', name: 'Maya', email: 'Maya@example.com' },
    })

    expect(mocks.grantCompIfListed).toHaveBeenCalledExactlyOnceWith(
      'Maya@example.com',
      mocks.compedEmails,
    )
    expect(order).toEqual(['username', 'promotions', 'comp'])
  })

  it('createUser grants nothing without a user id', async () => {
    await events().createUser!({ user: { name: 'Maya', email: 'maya@example.com' } })
    expect(mocks.grantSignupPromotions).not.toHaveBeenCalled()
    expect(mocks.grantCompIfListed).not.toHaveBeenCalled()
  })

  it('signIn heals unfinished grants for the signed-in user', async () => {
    await events().signIn!({ user: { id: 'user-1' }, account: { provider: 'google' } })
    expect(mocks.healPromotionGrants).toHaveBeenCalledWith('user-1')
    expect(mocks.syncGoogleAccount).toHaveBeenCalledWith({ provider: 'google' })
  })

  it('signIn heals even when the Google account sync throws', async () => {
    mocks.syncGoogleAccount.mockRejectedValueOnce(new Error('db down'))
    await expect(
      events().signIn!({ user: { id: 'user-1' }, account: { provider: 'google' } }),
    ).rejects.toThrow('db down')
    expect(mocks.healPromotionGrants).toHaveBeenCalledWith('user-1')
  })

  it('signIn heals nothing without a user id', async () => {
    await events().signIn!({ user: {}, account: null })
    expect(mocks.healPromotionGrants).not.toHaveBeenCalled()
    expect(mocks.syncGoogleAccount).not.toHaveBeenCalled()
  })
})
