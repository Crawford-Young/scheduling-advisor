// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// What each statement does to the rows is held on a real Postgres in
// tests/integration/google-link.pg.test.ts; this holds what is made of the answers.
vi.mock('server-only', () => ({}))
vi.mock('@/db', async () => {
  const { fakeNeon } = await import('./support/fake-neon')
  const neon = fakeNeon()
  return { db: neon.db, neon }
})
vi.mock('@/server/email/send', () => ({ emailIsOn: vi.fn() }))

import * as database from '@/db'
import {
  googleSignInState,
  linkGoogleAccount,
  unlinkGoogleAccount,
} from '@/server/auth/google-link'
import { emailIsOn } from '@/server/email/send'
import type { FakeNeon } from './support/fake-neon'

const { neon } = database as unknown as { neon: FakeNeon }
const LINK = { userId: 'ada', sessionToken: 'token', googleId: 'google-ada' }
const FREE = { linked: true, email: true, calendar: false }

beforeEach(() => {
  neon.reset()
  vi.mocked(emailIsOn).mockReturnValue(true)
})

describe('linkGoogleAccount', () => {
  it('asks nothing more once the sign-in is added', async () => {
    neon.answer([], [{ user_id: 'ada' }])
    expect(await linkGoogleAccount(LINK)).toBeNull()
    expect(neon.sent).toHaveLength(2)
  })

  it.each([
    [{ taken: true, linked: true }, 'account_already_linked_to_different_user'],
    [{ taken: false, linked: true }, 'google_already_linked'],
    [{ taken: false, linked: false }, 'unable_to_link_account'],
  ])('says why nothing was added: %o', async (row, refusal) => {
    neon.answer([], [], [row])
    expect(await linkGoogleAccount(LINK)).toBe(refusal)
  })
})

describe('googleSignInState', () => {
  it.each([
    [
      { ...FREE, linked: false, email: false },
      { linked: false, held: null },
    ],
    [FREE, { linked: true, held: null }],
    [
      { ...FREE, email: false, calendar: true },
      { linked: true, held: 'email' },
    ],
    [
      { ...FREE, calendar: true },
      { linked: true, held: 'calendar' },
    ],
  ])('reads %o', async (row, state) => {
    neon.answer([row])
    expect(await googleSignInState('ada')).toEqual(state)
  })
})

describe('unlinkGoogleAccount', () => {
  it('is done when no Google sign-in is left', async () => {
    neon.answer([], [], [{ ...FREE, linked: false }])
    expect(await unlinkGoogleAccount('ada')).toBeNull()
  })

  it('deletes nothing while no email can be sent', async () => {
    vi.mocked(emailIsOn).mockReturnValue(false)
    neon.answer([FREE])
    expect(await unlinkGoogleAccount('ada')).toBe('email')
    expect(neon.sent.map(({ query }) => query).join()).not.toMatch(/delete/i)
  })
})
