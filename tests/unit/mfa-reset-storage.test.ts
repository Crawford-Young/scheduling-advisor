// @vitest-environment node
import { sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The paths through the reset's storage modules. What each statement does to
// the rows is held on a real Postgres in tests/integration/mfa-reset.pg.test.ts.

vi.mock('@/db', async () => {
  const { fakeNeon } = await import('./support/fake-neon')
  const neon = fakeNeon()
  return { db: neon.db, neon }
})
vi.mock('@/env', () => ({
  env: { AUTH_SECRET: 'a-secret-only-for-tests', TOKEN_ENC_KEY: `${'A'.repeat(43)}=` },
}))
const error = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', () => ({ logger: { error } }))
const lock = vi.hoisted(() => vi.fn())
vi.mock('@/server/connections/google-account-lock', () => ({ lockGoogleAccount: lock }))

import * as database from '@/db'
import { encryptToken } from '@/lib/token-crypto'
import { revokeForgotten } from '@/server/connections/forget'
import { checkEmailCode, issueEmailCode, withdrawEmailCode } from '@/server/mfa/email-code'
import {
  cancelBySigningIn,
  cancelFromDevice,
  cancelWithToken,
  dropUnstartedReset,
  finishReset,
  isReady,
  openResetOf,
  prepareReset,
  readyAfter,
  resetNeedsGoogle,
  startReset,
} from '@/server/mfa/reset'
import type { FakeNeon } from './support/fake-neon'

const { neon } = database as unknown as { neon: FakeNeon }

const ASKED = { userId: 'ada', sessionId: 's1', purpose: 'reset-start' } as const
const SPENT = sql`select 1`
const STARTED = '2026-12-20T09:00:00.000Z'
const ROW = { id: 'r1', startedAt: STARTED, allowed: true }
const RESET = {
  id: 'r1',
  readyAt: new Date('2026-12-23T09:00:00Z'),
  lapsesAt: new Date('2026-12-30T09:00:00Z'),
  deviceCancelAllowed: true,
}

beforeEach(() => {
  neon.reset()
  error.mockReset()
})

describe('an emailed code', () => {
  it('is six digits, and is not in what is stored', async () => {
    neon.answer([])
    const { id, code } = await issueEmailCode(ASKED)
    expect(code).toMatch(/^\d{6}$/)
    const [{ params }] = neon.sent as unknown as readonly [{ readonly params: unknown[] }]
    expect(params).toContain(id)
    expect(params).not.toContain(code)
  })

  it('is taken back when nobody will read it', async () => {
    neon.answer([])
    await withdrawEmailCode('c1')
    expect(neon.sent).toHaveLength(1)
  })

  it('never reaches the database unless it is six digits', async () => {
    expect(await checkEmailCode(ASKED, '12345')).toBeNull()
    expect(neon.sent).toHaveLength(0)
  })

  it('is refused when none is waiting, or it is another one', async () => {
    neon.answer([])
    expect(await checkEmailCode(ASKED, '123456')).toBeNull()
    neon.answer([{ id: 'c1', hash: 'f'.repeat(64) }])
    expect(await checkEmailCode(ASKED, '123456')).toBeNull()
  })

  it('answers the write that spends it, spaces and all', async () => {
    neon.answer([])
    const { code } = await issueEmailCode(ASKED)
    const [{ params }] = neon.sent as unknown as readonly [{ readonly params: unknown[] }]
    const hash = params.find((value) => /^[0-9a-f]{64}$/.test(String(value)))
    neon.answer([{ id: 'c1', hash }])
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`
    expect(await checkEmailCode(ASKED, spaced)).not.toBeNull()
  })
})

describe('a reset', () => {
  it('can be finished 72 hours after it started, for 7 days', async () => {
    neon.answer([ROW])
    expect(await openResetOf('ada')).toEqual(RESET)
    expect(readyAfter(new Date(STARTED))).toEqual(RESET.readyAt)
    expect(isReady(RESET, new Date(RESET.readyAt.getTime() - 1))).toBe(false)
    expect(isReady(RESET, RESET.readyAt)).toBe(true)
    expect(isReady({ ...RESET, readyAt: new Date(0) })).toBe(true)
  })

  it('may not be there', async () => {
    neon.answer([])
    expect(await openResetOf('ada')).toBeNull()
  })

  it('is written down, unless its code was spent or another is open', async () => {
    neon.answer([], [], [], [{ id: 'r1' }])
    expect(await prepareReset('ada', SPENT, 'secret')).toBe('r1')
    expect(JSON.stringify(neon.sent)).not.toContain('"secret"')
    neon.answer([], [], [], [])
    expect(await prepareReset('ada', SPENT, 'secret')).toBeNull()
  })

  it('starts, unless its link cancelled it first', async () => {
    neon.answer([ROW])
    expect(await startReset('r1')).toEqual(RESET)
    neon.answer([])
    expect(await startReset('r1')).toBeNull()
  })

  it('is dropped when nobody could be warned', async () => {
    neon.answer([])
    await dropUnstartedReset('r1')
    expect(neon.sent).toHaveLength(1)
  })

  it('is cancelled from a device, by signing in, or with the link', async () => {
    neon.answer([{ id: 'r1' }])
    expect(await cancelFromDevice('ada', 's1')).toBe('r1')
    neon.answer([])
    expect(await cancelFromDevice('ada', 's1')).toBeNull()
    neon.answer([{ id: 'r1' }])
    expect(await cancelBySigningIn('ada')).toBe('r1')
    neon.answer([{ id: 'r1', userId: 'ada' }])
    expect(await cancelWithToken('secret')).toEqual({ id: 'r1', userId: 'ada' })
    neon.answer([])
    expect(await cancelWithToken('secret')).toBeNull()
  })

  it('finishes with what is left to revoke, or not at all', async () => {
    neon.answer([], [], [{ id: 'r1', forgotten: [] }])
    expect(await finishReset('ada', SPENT)).toEqual({ id: 'r1', forgotten: [] })
    neon.answer([], [], [])
    expect(await finishReset('ada', SPENT)).toBeNull()
  })
})

describe('a reset asked for by a session', () => {
  const user = { id: 'ada' } as Parameters<typeof resetNeedsGoogle>[0]['user']

  it('needs no look at the account unless an emailed code opened it', async () => {
    expect(await resetNeedsGoogle({ user, byEmailCode: false })).toBe(false)
    expect(neon.sent).toHaveLength(0)
  })

  it('waits for Google when an emailed code did, and the account signs in with Google', async () => {
    neon.answer([{ userId: 'ada' }])
    expect(await resetNeedsGoogle({ user, byEmailCode: true })).toBe(true)
    neon.answer([])
    expect(await resetNeedsGoogle({ user, byEmailCode: true })).toBe(false)
  })
})

describe('revokeForgotten', () => {
  const GRANT = [{ account: 'g1', token: encryptToken('refresh-1') }]
  const answers = vi.fn<typeof fetch>()

  beforeEach(() => {
    answers.mockReset()
    vi.stubGlobal('fetch', answers)
    lock.mockReset().mockResolvedValue({ status: 'held', release: vi.fn() })
  })

  it('has nothing to do for someone who connected nothing', async () => {
    await revokeForgotten('ada', [])
    expect(lock).not.toHaveBeenCalled()
    expect(answers).not.toHaveBeenCalled()
  })

  it('ends one grant for each account, with the token listed last', async () => {
    neon.answer([], [], [], [])
    answers.mockImplementation(async () => new Response())
    await revokeForgotten('ada', [
      ...GRANT,
      { account: 'g2', token: encryptToken('other') },
      { account: 'g1', token: encryptToken('refresh-2') },
    ])
    expect(lock.mock.calls).toEqual([['g1'], ['g2']])
    const bodies = answers.mock.calls.map(([, init]) => String(init?.body))
    expect(bodies.sort()).toEqual(['token=other', 'token=refresh-2'])
  })

  it('ends each grant at Google, with the token in the body', async () => {
    neon.answer([], [])
    answers.mockResolvedValue(new Response())
    await revokeForgotten('ada', GRANT)
    const [url, init] = answers.mock.calls[0]!
    expect(String(url)).not.toContain('refresh-1')
    expect(String(init?.body)).toBe('token=refresh-1')
    expect(error).not.toHaveBeenCalled()
  })

  it.each([
    ['refuses', async () => new Response(null, { status: 400 })],
    ['cannot be reached', async () => Promise.reject(new Error('offline'))],
  ])('only logs when Google %s', async (_what, answer) => {
    neon.answer([], [])
    answers.mockImplementation(answer)
    await expect(revokeForgotten('ada', GRANT)).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledOnce()
  })
})
