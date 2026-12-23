// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The paths through the second step's storage modules. What each statement does
// to the rows, two at once included, is held on a real Postgres in
// tests/integration/mfa.pg.test.ts.

const jar = vi.hoisted(() => new Map<string, string>())
const jarSet = vi.hoisted(() => vi.fn())
vi.mock('@/db', async () => {
  const { fakeNeon } = await import('./support/fake-neon')
  const neon = fakeNeon()
  return { db: neon.db, neon }
})
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: jarSet,
  }),
}))
vi.mock('@/env', () => ({
  env: { NEXT_PUBLIC_APP_URL: 'https://cybond.example', TOKEN_ENC_KEY: `${'A'.repeat(43)}=` },
}))
const warn = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', () => ({ logger: { warn } }))

import * as database from '@/db'
import { encryptToken } from '@/lib/token-crypto'
import {
  acceptAuthenticatorCode,
  authenticatorSince,
  confirmAuthenticator,
  removeAuthenticator,
  startAuthenticator,
} from '@/server/mfa/authenticator'
import { signOutDevice, signOutEverywhere, signedInDevices } from '@/server/mfa/devices'
import { PASSKEY_COOKIE } from '@/server/mfa/passkey-challenge'
import {
  MAX_PASSKEYS,
  finishPasskeyCheck,
  finishPasskeyRegistration,
  finishPasskeySignIn,
  listPasskeys,
  removePasskey,
  startPasskeyCheck,
  startPasskeyRegistration,
  startPasskeySignIn,
} from '@/server/mfa/passkeys'
import { recoveryCodesHeld } from '@/server/mfa/state'
import {
  markRecoveryCodesSaved,
  replaceRecoveryCodes,
  spendRecoveryCode,
} from '@/server/mfa/statements'
import { STEP_MS, codeAt } from '@/server/mfa/totp'
import { SoftwarePasskey } from '../integration/support/software-passkey'
import type { FakeNeon } from './support/fake-neon'

const { neon } = database as unknown as { neon: FakeNeon }

const SECRET = 'A'.repeat(32)
const USER = 'user-1'
const SESSION = 'session-1'
const AT = '2026-12-23T12:00:00.000Z'
const CHALLENGE = 'Y2hhbGxlbmdl'
const CHALLENGE_ID = '7b0e6a2c-2f0f-4c1b-9d62-3a8f5f1c2d11'
const NOTHING = [] as const
const ONE = [{ id: 'x' }]

const code = () => codeAt(SECRET, Math.floor(Date.now() / STEP_MS))
const app = (over: Record<string, unknown> = {}) => [
  {
    user_id: USER,
    secret: null,
    pending_secret: null,
    pending_since: null,
    last_used_step: null,
    confirmed_at: null,
    ...over,
  },
]
function device(): SoftwarePasskey {
  const key = new SoftwarePasskey({ origin: 'https://cybond.example', rpId: 'cybond.example' })
  key.owner = USER
  return key
}

/** The columns of a stored passkey, in the table's own order. */
const held = (key: { readonly id: string }, publicKey = '') => ({
  id: 'passkey-1',
  user_id: USER,
  credential_id: key.id,
  public_key: publicKey,
  counter: 0,
  transports: '["internal"]',
  name: 'Chrome on Mac',
  created_at: AT,
  last_used_at: null,
})

beforeEach(() => {
  neon.reset()
  jar.clear()
  jar.set(PASSKEY_COOKIE, CHALLENGE_ID)
  jarSet.mockClear()
  warn.mockClear()
})

describe('the authenticator app', () => {
  it('starts with a secret to read or type', async () => {
    neon.answer([{ pending_secret: encryptToken(SECRET) }])
    const { secret, qr } = await startAuthenticator(USER, 'ada@example.test')
    expect(secret).toBe(SECRET)
    expect(qr.path).toMatch(/^M/)
    expect(JSON.stringify(neon.sent)).not.toContain(secret)
  })

  it('is confirmed by a code from the waiting secret', async () => {
    const waiting = app({ pending_secret: encryptToken(SECRET) })
    neon.answer(waiting, NOTHING, [{ added: 1, made: 10 }])
    expect((await confirmAuthenticator(USER, SESSION, code()))?.recoveryCodes).toHaveLength(10)
    neon.answer(waiting, NOTHING, [{ added: 1, made: 0 }])
    expect(await confirmAuthenticator(USER, SESSION, code())).toEqual({ recoveryCodes: null })
    neon.answer(waiting, NOTHING, [{ added: 0, made: 0 }])
    expect(await confirmAuthenticator(USER, SESSION, code())).toBeNull()
  })

  it('writes nothing for a wrong code, or with none waiting', async () => {
    neon.answer(NOTHING, app(), app({ pending_secret: encryptToken(SECRET) }))
    expect(await confirmAuthenticator(USER, SESSION, code())).toBeNull()
    expect(await confirmAuthenticator(USER, SESSION, code())).toBeNull()
    expect(await confirmAuthenticator(USER, SESSION, 'abc')).toBeNull()
    neon.answer(NOTHING, app({ secret: encryptToken(SECRET) }))
    expect(await acceptAuthenticatorCode(USER, SESSION, code())).toBe(false)
    expect(await acceptAuthenticatorCode(USER, SESSION, 'abc')).toBe(false)
    expect(neon.sent.every(({ query }) => query.startsWith('select'))).toBe(true)
  })

  it('passes the second step when the statement took the code', async () => {
    const used = app({ secret: encryptToken(SECRET), confirmed_at: AT })
    neon.answer(used, ONE, used, NOTHING, used, NOTHING)
    expect(await acceptAuthenticatorCode(USER, SESSION, code())).toBe(true)
    expect(await acceptAuthenticatorCode(USER, SESSION, code())).toBe(false)
    expect(await authenticatorSince(USER)).toEqual(new Date(AT))
    expect(await authenticatorSince(USER)).toBeNull()
  })

  it('is refused, not an error, when its secret can no longer be read', async () => {
    neon.answer(app({ pending_secret: 'v1:lost' }), app({ secret: 'v1:lost', confirmed_at: AT }))
    expect(await confirmAuthenticator(USER, SESSION, code())).toBeNull()
    expect(await acceptAuthenticatorCode(USER, SESSION, code())).toBe(false)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('says whether there was one to remove', async () => {
    neon.answer(NOTHING, ONE)
    expect(await removeAuthenticator(USER)).toBe(true)
    expect(await removeAuthenticator(USER)).toBe(false)
  })
})

describe('recovery codes', () => {
  it('are counted, spent and replaced', async () => {
    neon.answer([{ left: 4, saved: 4 }], [{ left: 10, saved: 0 }])
    expect(await recoveryCodesHeld(USER)).toEqual({ left: 4, saved: true })
    expect(await recoveryCodesHeld(USER)).toEqual({ left: 10, saved: false })
    neon.answer(ONE)
    expect(await spendRecoveryCode(USER, SESSION, 'AAAA-AAAA-AAAA-AAAA')).toBe(true)
    neon.reset()
    expect(await spendRecoveryCode(USER, SESSION, 'no code')).toBe(false)
    expect(neon.sent).toEqual([])
    neon.answer(
      NOTHING,
      NOTHING,
      Array.from({ length: 10 }, () => ONE[0]!),
    )
    expect(await replaceRecoveryCodes(USER)).toHaveLength(10)
    expect(await replaceRecoveryCodes(USER)).toBeNull()
  })

  it('are marked as written down by one of them', async () => {
    neon.answer(ONE, NOTHING)
    expect(await markRecoveryCodesSaved(USER, 'AAAA-AAAA-AAAA-AAAA')).toBe(true)
    expect(await markRecoveryCodesSaved(USER, 'AAAA-AAAA-AAAA-AAAA')).toBe(false)
    neon.reset()
    expect(await markRecoveryCodesSaved(USER, 'no code')).toBe(false)
    expect(neon.sent).toEqual([])
  })
})

describe('devices', () => {
  it('are listed and signed out', async () => {
    neon.answer([{ id: SESSION, device_label: 'Edge on Windows', created_at: AT }], ONE)
    expect(await signedInDevices(USER)).toEqual([
      { id: SESSION, label: 'Edge on Windows', signedInAt: new Date(AT) },
    ])
    expect(await signOutDevice(USER, SESSION)).toBe(true)
    expect(await signOutDevice(USER, SESSION)).toBe(false)
    await signOutEverywhere(USER)
    expect(neon.sent.at(-1)).toMatchObject({ params: [USER] })
  })
})

describe('passkeys', () => {
  const challenge = [{ challenge: CHALLENGE }]

  /** The public key as it is stored, taken from what a registration sends. */
  async function register(key: SoftwarePasskey, name: string | null): Promise<string> {
    neon.answer(challenge, NOTHING, [{ added: 1, made: 0 }])
    const added = await finishPasskeyRegistration(USER, SESSION, key.register(CHALLENGE), name)
    expect(added).toEqual({ recoveryCodes: null })
    const { params } = neon.sent.at(-1)!
    expect(params).toContain(name ?? 'Passkey')
    const publicKey = params[params.indexOf(key.id) + 1]
    neon.reset()
    return publicKey as string
  }

  it('are asked for with a challenge the browser holds only the id of', async () => {
    neon.answer([held({ id: 'b2xk' })], NOTHING, [{ id: CHALLENGE_ID }])
    const options = await startPasskeyRegistration(USER, 'ada@example.test')
    expect(options).toMatchObject({
      rp: { id: 'cybond.example' },
      excludeCredentials: [{ id: 'b2xk' }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    })
    expect(jarSet).toHaveBeenCalledWith(
      PASSKEY_COOKIE,
      CHALLENGE_ID,
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: 'strict', maxAge: 300 }),
    )
    neon.answer(Array.from({ length: MAX_PASSKEYS }, () => held({ id: 'b2xk' })))
    expect(await startPasskeyRegistration(USER, 'ada@example.test')).toBeNull()

    neon.answer(NOTHING, [{ id: CHALLENGE_ID }])
    expect(await startPasskeySignIn()).toMatchObject({ userVerification: 'required' })
    neon.answer([held({ id: 'b2xk' })], NOTHING, [{ id: CHALLENGE_ID }], NOTHING)
    expect((await startPasskeyCheck(USER))?.allowCredentials).toMatchObject([{ id: 'b2xk' }])
    expect(await startPasskeyCheck(USER)).toBeNull()
  })

  it('sign in and pass the second step with a good answer', async () => {
    const key = device()
    const stored = [held(key, await register(key, 'Chrome on Mac'))]
    neon.answer(challenge, stored, [{ user_id: USER }], challenge, stored, NOTHING)
    expect(await finishPasskeySignIn(key.answer(CHALLENGE))).toEqual({
      userId: USER,
      passkeyId: 'passkey-1',
    })
    expect(await finishPasskeySignIn(key.answer(CHALLENGE))).toBeNull()
    neon.answer(challenge, stored, ONE)
    expect(await finishPasskeyCheck(USER, SESSION, key.answer(CHALLENGE))).toBe(true)
    neon.answer(stored)
    expect(await listPasskeys(USER)).toEqual([
      { id: 'passkey-1', name: 'Chrome on Mac', createdAt: new Date(AT), lastUsedAt: null },
    ])
  })

  it('are refused without a challenge, a known passkey or a good answer', async () => {
    const key = device()
    const publicKey = await register(key, null)
    expect(await finishPasskeySignIn(key.answer(CHALLENGE))).toBeNull()
    expect(await finishPasskeyRegistration(USER, SESSION, key.register(CHALLENGE), null)).toBeNull()
    jar.clear()
    expect(await finishPasskeySignIn(key.answer(CHALLENGE))).toBeNull()
    jar.set(PASSKEY_COOKIE, CHALLENGE_ID)

    neon.answer(challenge, NOTHING)
    expect(await finishPasskeyCheck(USER, SESSION, key.answer(CHALLENGE))).toBe(false)
    neon.answer(challenge, [held(key, publicKey)])
    expect(await finishPasskeySignIn(key.answer(CHALLENGE, { verified: false }))).toBeNull()
    neon.answer(challenge, [held(key, publicKey)])
    // Signed by another device under this one's name.
    const forged = { ...device().answer(CHALLENGE), id: key.id, rawId: key.id }
    expect(await finishPasskeySignIn(forged)).toBeNull()
    neon.answer(challenge, [held(key, publicKey)])
    key.owner = 'someone-else'
    expect(await finishPasskeySignIn(key.answer(CHALLENGE))).toBeNull()
    neon.answer(challenge)
    const unverified = key.register(CHALLENGE, { verified: false })
    expect(await finishPasskeyRegistration(USER, SESSION, unverified, null)).toBeNull()
  })

  it('are removed only from their owner', async () => {
    neon.answer(NOTHING, ONE)
    expect(await removePasskey(USER, 'passkey-1')).toBe(true)
    expect(neon.sent[1]!.params).toEqual(['passkey-1', USER])
  })
})
