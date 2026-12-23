// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The code that signs someone in, and the cookie that ties it to one browser.
// What each statement does to the rows is held on a real Postgres in
// tests/integration/sign-in-code.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('@/db', async () => {
  const { fakeNeon } = await import('./support/fake-neon')
  const neon = fakeNeon()
  return { db: neon.db, neon }
})
vi.mock('@/env', () => ({ env: { AUTH_SECRET: 'a-secret-only-for-tests' } }))

import * as database from '@/db'
import { issueSignInCode, spendSignInCode, withdrawSignInCode } from '@/server/auth/sign-in-code'
import {
  SIGN_IN_COOKIE,
  SIGN_IN_COOKIE_OPTIONS,
  openSignInTicket,
  sealSignInTicket,
} from '@/server/auth/sign-in-code-cookie'
import type { FakeNeon } from './support/fake-neon'

const { neon } = database as unknown as { neon: FakeNeon }
const ADA = 'ada@example.test'
const NOW = 1_800_000_000
const TEN_MINUTES = 600
const ASKED = { id: '93000000-0000-4000-8000-000000000691', email: ADA, returnTo: '/goals' }

const hashSent = (): unknown =>
  neon.sent.flatMap(({ params }) => params).find((value) => /^[0-9a-f]{64}$/.test(String(value)))

beforeEach(() => neon.reset())

describe('a sign-in code', () => {
  it('is six digits, and neither it nor the address is in what is stored', async () => {
    const { id, code } = await issueSignInCode(ADA)
    expect(code).toMatch(/^\d{6}$/)
    const sent = JSON.stringify(neon.sent)
    expect(sent).toContain(id)
    expect(sent).not.toContain(`"${code}"`)
    expect(sent).not.toContain(ADA)
  })

  it('is taken back when nobody will read it', async () => {
    await withdrawSignInCode(ASKED.id)
    expect(neon.sent).toHaveLength(1)
  })

  it('costs no try unless it is six digits', async () => {
    expect(await spendSignInCode(ASKED, '12345')).toBe(false)
    expect(neon.sent).toHaveLength(0)
  })

  it('is refused when none is waiting, or it is another one', async () => {
    expect(await spendSignInCode(ASKED, '123456')).toBe(false)
    neon.answer([{ hash: 'f'.repeat(64) }])
    expect(await spendSignInCode(ASKED, '123456')).toBe(false)
  })

  it('is accepted, spaces and all, by whoever spends it first', async () => {
    const { id, code } = await issueSignInCode(ADA)
    const hash = hashSent()
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`
    neon.answer([{ hash }], [{ id }])
    expect(await spendSignInCode({ id, email: ADA }, spaced)).toBe(true)
    neon.answer([{ hash }], [])
    expect(await spendSignInCode({ id, email: ADA }, spaced)).toBe(false)
  })

  it('is good for the address it was sent to only', async () => {
    const { id, code } = await issueSignInCode(ADA)
    neon.answer([{ hash: hashSent() }], [{ id }])
    expect(await spendSignInCode({ id, email: 'eve@example.test' }, code)).toBe(false)
  })
})

describe('the cookie of the browser that asked', () => {
  it('is out of reach of scripts, other hosts and plain http, and lasts as long as the code', () => {
    expect(SIGN_IN_COOKIE).toMatch(/^__Host-/)
    expect(SIGN_IN_COOKIE_OPTIONS).toEqual({
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: TEN_MINUTES,
    })
  })

  it('gives back what was asked until it ends', () => {
    const value = sealSignInTicket(ASKED, NOW)
    const expiresAt = NOW + TEN_MINUTES
    expect(openSignInTicket(value, NOW)).toEqual({ ...ASKED, expiresAt })
    expect(openSignInTicket(value, expiresAt)).toBeNull()
  })

  it('is nothing when it is missing or was altered', () => {
    const [, mac] = sealSignInTicket(ASKED, NOW).split('.')
    const [other] = sealSignInTicket({ ...ASKED, email: 'eve@example.test' }, NOW).split('.')
    expect(openSignInTicket(undefined, NOW)).toBeNull()
    expect(openSignInTicket(`${other}.${mac}`, NOW)).toBeNull()
  })
})
