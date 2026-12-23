// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks, rows, held } = vi.hoisted(() => ({
  mocks: {
    compedEmails: new Set(['maya@example.test']),
    grantCompIfListed: vi.fn(),
    assignDefaultUsername: vi.fn(),
    grantSignupPromotions: vi.fn(),
    healPromotionGrants: vi.fn(),
    reportError: vi.fn(),
    updated: vi.fn(),
    deleted: vi.fn(),
  },
  rows: vi.fn(),
  held: vi.fn(),
}))
vi.mock('@/env', () => ({ env: { COMPED_EMAILS: 'maya@example.test' } }))
// What the queries match is held against Postgres (tests/integration/auth-engine.pg.test.ts).
vi.mock('@/db', () => ({
  db: {
    // One read stops at a row, the other is awaited as it is.
    select: () => ({
      from: () => ({
        where: () => ({ limit: rows, then: (done: (found: unknown) => void) => done(held()) }),
      }),
    }),
    delete: () => ({ where: mocks.deleted }),
    update: () => ({ set: (values: unknown) => ({ where: async () => mocks.updated(values) }) }),
  },
}))
vi.mock('@/lib/report-error', () => ({ reportError: mocks.reportError }))
vi.mock('@/server/default-username', () => ({ assignDefaultUsername: mocks.assignDefaultUsername }))
vi.mock('@/server/comped-accounts', () => ({
  grantCompIfListed: mocks.grantCompIfListed,
  parseCompedEmails: (raw: string) => (raw === 'maya@example.test' ? mocks.compedEmails : null),
}))
vi.mock('@/server/promotions', () => ({
  grantSignupPromotions: mocks.grantSignupPromotions,
  healPromotionGrants: mocks.healPromotionGrants,
}))

import {
  afterSignIn,
  emailIsTaken,
  endReplacedSession,
  markEmailVerified,
  passkeyIsHeld,
  welcomeNewUser,
} from './sign-in-steps'

const order: string[] = []
/** Finishes a tick late, so a step that is not awaited shows. */
const step = (name: string) => async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  order.push(name)
}

beforeEach(() => {
  vi.resetAllMocks()
  order.length = 0
  mocks.assignDefaultUsername.mockImplementation(step('username'))
  mocks.grantSignupPromotions.mockImplementation(step('promotions'))
  mocks.grantCompIfListed.mockImplementation(step('comp'))
  mocks.healPromotionGrants.mockImplementation(step('heal'))
})

describe('welcomeNewUser', () => {
  it('assigns a username, then grants the active signup deals', async () => {
    await welcomeNewUser('user-1', 'Maya')
    expect(order).toEqual(['username', 'promotions'])
    expect(mocks.assignDefaultUsername).toHaveBeenCalledWith('user-1', 'Maya')
    expect(mocks.grantSignupPromotions).toHaveBeenCalledWith('user-1')
  })
})

describe('passkeyIsHeld', () => {
  it('says whether the passkey is still there', async () => {
    held.mockReturnValueOnce([{ id: 'p1' }]).mockReturnValueOnce([])
    expect(await passkeyIsHeld('p1')).toBe(true)
    expect(await passkeyIsHeld('p1')).toBe(false)
  })
})

describe('endReplacedSession', () => {
  it('ends it, and lets the sign-in go on when it could not', async () => {
    await endReplacedSession('old-token')
    expect(mocks.deleted).toHaveBeenCalledOnce()
    expect(mocks.reportError).not.toHaveBeenCalled()
    const failure = new Error('database away')
    mocks.deleted.mockRejectedValueOnce(failure)
    await expect(endReplacedSession('old-token')).resolves.toBeUndefined()
    expect(mocks.reportError).toHaveBeenCalledExactlyOnceWith(failure)
  })
})

describe('afterSignIn', () => {
  it('comps a listed address, then heals unfinished grants', async () => {
    rows.mockResolvedValue([{ email: 'Maya@example.test', verified: true }])
    await afterSignIn('user-1')
    expect(order).toEqual(['comp', 'heal'])
    expect(mocks.grantCompIfListed).toHaveBeenCalledWith('Maya@example.test', mocks.compedEmails)
    expect(mocks.healPromotionGrants).toHaveBeenCalledWith('user-1')
  })

  it.each([
    ['nobody has verified the address', [{ email: 'maya@example.test', verified: false }]],
    ['the account is gone', []],
  ])('comps nothing when %s', async (_label, found) => {
    rows.mockResolvedValue(found)
    await afterSignIn('user-1')
    expect(order).toEqual(['heal'])
  })

  it.each([
    ['the comp', () => mocks.grantCompIfListed.mockRejectedValue(new Error('db down'))],
    ['the read', () => rows.mockRejectedValue(new Error('db down'))],
  ])(
    'reports a failure of %s, still heals, and never refuses the sign-in',
    async (_label, fail) => {
      rows.mockResolvedValue([{ email: 'maya@example.test', verified: true }])
      fail()
      await expect(afterSignIn('user-1')).resolves.toBeUndefined()
      expect(mocks.reportError).toHaveBeenCalledWith(new Error('db down'))
      expect(order).toEqual(['heal'])
    },
  )
})

describe('the two address checks', () => {
  it('answers whether an account holds the address', async () => {
    rows.mockResolvedValueOnce([{ id: 'user-1' }]).mockResolvedValueOnce([])
    expect(await emailIsTaken('Maya@example.test')).toBe(true)
    expect(await emailIsTaken('noor@example.test')).toBe(false)
  })

  it('records only that the address is verified', async () => {
    await markEmailVerified('user-1', 'maya@example.test')
    expect(mocks.updated).toHaveBeenCalledExactlyOnceWith({ emailIsVerified: true })
  })
})
