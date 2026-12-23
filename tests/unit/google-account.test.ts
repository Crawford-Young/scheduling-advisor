// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/db', async () => {
  const { fakeNeon } = await import('./support/fake-neon')
  const neon = fakeNeon()
  return { db: neon.db, neon }
})
vi.mock('@/server/email/send', () => ({ emailIsOn: vi.fn() }))

import * as database from '@/db'
import { signsInByEmailOnly } from '@/server/auth/google-account'
import { emailIsOn } from '@/server/email/send'
import type { FakeNeon } from './support/fake-neon'

const { neon } = database as unknown as { neon: FakeNeon }

beforeEach(() => {
  neon.reset()
  vi.mocked(emailIsOn).mockReturnValue(true)
})

describe('signsInByEmailOnly', () => {
  it('is true only for an account with no Google sign-in', async () => {
    neon.answer([])
    expect(await signsInByEmailOnly('ada')).toBe(true)
    neon.answer([{ userId: 'ada' }])
    expect(await signsInByEmailOnly('ada')).toBe(false)
  })

  it('is false while no email can be sent', async () => {
    vi.mocked(emailIsOn).mockReturnValue(false)
    expect(await signsInByEmailOnly('ada')).toBe(false)
    expect(neon.sent).toHaveLength(0)
  })
})
