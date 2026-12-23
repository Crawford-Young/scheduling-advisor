import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The second step on a real Postgres (docs/agents/mfa.md): what it stores,
// what is taken once only, and what each change does to the other sessions.
// The passkey is made of code but signs for real (support/software-passkey.ts).

const jar = vi.hoisted(() => new Map<string, string>())
vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string) => void jar.set(name, value),
  }),
}))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  accounts,
  authSessions,
  authenticatorApps,
  passkeyChallenges,
  passkeys,
  recoveryCodes,
  users,
} from '@/db/schema'
import {
  acceptAuthenticatorCode,
  authenticatorSince,
  confirmAuthenticator,
  removeAuthenticator,
  startAuthenticator,
} from '@/server/mfa/authenticator'
import { signOutDevice, signOutEverywhere, signedInDevices } from '@/server/mfa/devices'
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
import { hasSecondStep, recoveryCodesHeld } from '@/server/mfa/state'
import {
  markRecoveryCodesSaved,
  replaceRecoveryCodes,
  spendRecoveryCode,
} from '@/server/mfa/statements'
import { STEP_MS, codeAt } from '@/server/mfa/totp'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'
import { SoftwarePasskey, type AnswerOptions } from './support/software-passkey'

const ADA = 'ada'
const BOB = 'bob'
const HERE = 'ada-here'
const THERE = 'ada-there'
const BOBS = 'bob-here'
const EMAIL = 'ada@example.test'
const SITE = { origin: 'http://localhost:3000', rpId: 'localhost' }
const DAY_MS = 86_400_000
const WRONG_CODE = 'AAAA-AAAA-AAAA-AAAA'

const recoveryCodesLeft = async (userId: string) => (await recoveryCodesHeld(userId)).left
const thisStep = () => Math.floor(Date.now() / STEP_MS)

beforeAll(resetDatabase)

beforeEach(async () => {
  jar.clear()
  await db.delete(users)
  await db.delete(passkeyChallenges)
  await db.insert(users).values([
    { id: ADA, email: EMAIL },
    { id: BOB, email: 'bob@example.test' },
  ])
  await db.insert(accounts).values({
    userId: ADA,
    type: 'oidc',
    provider: 'google',
    providerAccountId: 'google-ada',
  })
  const expiresAt = new Date(Date.now() + DAY_MS)
  await db.insert(authSessions).values([
    { id: HERE, token: 'token-here', userId: ADA, expiresAt, deviceLabel: 'Chrome on Mac' },
    { id: THERE, token: 'token-there', userId: ADA, expiresAt },
    { id: BOBS, token: 'token-bob', userId: BOB, expiresAt },
  ])
})

afterEach(restoreFetch)

/** The sessions whose second step counts as passed. */
async function passed(): Promise<string[]> {
  const rows = await db.select().from(authSessions).orderBy(authSessions.id)
  return rows.filter((row) => row.mfaPassedAt !== null).map((row) => row.id)
}

async function forgetPassed(): Promise<void> {
  await db.update(authSessions).set({ mfaPassedAt: null })
}

/** An authenticator app in use, with the codes it gave. The step it was confirmed with is spent. */
async function addApp(): Promise<{ secret: string; codes: readonly string[] | null }> {
  const { secret } = await startAuthenticator(ADA, EMAIL)
  const added = await confirmAuthenticator(ADA, HERE, codeAt(secret, thisStep() - 1))
  return { secret, codes: added!.recoveryCodes }
}

async function addPasskey(device = new SoftwarePasskey(SITE), name: string | null = 'Chrome') {
  const options = await startPasskeyRegistration(ADA, EMAIL)
  const added = await finishPasskeyRegistration(
    ADA,
    HERE,
    device.register(options!.challenge),
    name,
  )
  return { device, added }
}

describe('an authenticator app', () => {
  it('is in use only once a code from it was typed', async () => {
    const { secret, qr } = await startAuthenticator(ADA, EMAIL)
    expect(qr.size).toBeGreaterThan(20)
    expect(qr.path).toMatch(/^M\d+ \d+h1v1h-1z/)
    expect(await hasSecondStep(ADA)).toBe(false)
    expect(await acceptAuthenticatorCode(ADA, HERE, codeAt(secret, thisStep()))).toBe(false)

    expect(await confirmAuthenticator(ADA, HERE, '000000')).toBeNull()
    expect(await authenticatorSince(ADA)).toBeNull()
    expect(await passed()).toEqual([])

    const added = await confirmAuthenticator(ADA, HERE, codeAt(secret, thisStep()))
    expect(added?.recoveryCodes).toHaveLength(10)
    expect(await hasSecondStep(ADA)).toBe(true)
    expect(await authenticatorSince(ADA)).toBeInstanceOf(Date)
    // Every other device has the second step to pass from now on.
    expect(await passed()).toEqual([HERE])
  })

  it('keeps its secret encrypted, waiting or in use', async () => {
    const { secret } = await startAuthenticator(ADA, EMAIL)
    const [waiting] = await db.select().from(authenticatorApps)
    expect(waiting!.pendingSecret).toMatch(/^v1:/)
    expect(waiting!.pendingSecret).not.toContain(secret)
    await confirmAuthenticator(ADA, HERE, codeAt(secret, thisStep()))
    const [used] = await db.select().from(authenticatorApps)
    expect(used).toMatchObject({ secret: waiting!.pendingSecret, pendingSecret: null })
  })

  it('passes the second step with a code, once', async () => {
    const { secret } = await addApp()
    await forgetPassed()
    const code = codeAt(secret, thisStep())
    const answers = await Promise.all([
      acceptAuthenticatorCode(ADA, HERE, code),
      acceptAuthenticatorCode(ADA, THERE, code),
    ])
    expect(answers.filter(Boolean)).toHaveLength(1)
    expect(await passed()).toHaveLength(1)
    expect(await acceptAuthenticatorCode(ADA, THERE, code)).toBe(false)
  })

  it('waits with the same secret when it is started again soon, and a new one later', async () => {
    const first = await startAuthenticator(ADA, EMAIL)
    expect((await startAuthenticator(ADA, EMAIL)).secret).toBe(first.secret)
    await db.update(authenticatorApps).set({ pendingSince: sql`now() - interval '16 minutes'` })
    const later = await startAuthenticator(ADA, EMAIL)
    expect(later.secret).not.toBe(first.secret)
    // Counted from when it was made, so asking often does not keep it alive.
    expect((await startAuthenticator(ADA, EMAIL)).secret).toBe(later.secret)
  })

  it('starts afresh once the last one was confirmed', async () => {
    const { secret } = await addApp()
    expect((await startAuthenticator(ADA, EMAIL)).secret).not.toBe(secret)
  })

  it('does not take the code that confirmed it again', async () => {
    const { secret } = await startAuthenticator(ADA, EMAIL)
    const code = codeAt(secret, thisStep())
    await confirmAuthenticator(ADA, HERE, code)
    expect(await acceptAuthenticatorCode(ADA, THERE, code)).toBe(false)
  })

  it('never passes the second step of someone else’s session', async () => {
    const { secret } = await addApp()
    expect(await acceptAuthenticatorCode(ADA, BOBS, codeAt(secret, thisStep()))).toBe(false)
    expect(await passed()).toEqual([HERE])
  })

  it('stays in use while a new one waits, then gives way to it', async () => {
    const { secret: old } = await addApp()
    const { secret: next } = await startAuthenticator(ADA, EMAIL)
    expect(await acceptAuthenticatorCode(ADA, THERE, codeAt(old, thisStep()))).toBe(true)
    const added = await confirmAuthenticator(ADA, HERE, codeAt(next, thisStep()))
    expect(added).toEqual({ recoveryCodes: null })
    expect(await acceptAuthenticatorCode(ADA, THERE, codeAt(old, thisStep() + 1))).toBe(false)
    expect(await acceptAuthenticatorCode(ADA, THERE, codeAt(next, thisStep() + 1))).toBe(true)
  })

  it('is not confirmed by a code of a secret replaced meanwhile', async () => {
    const { secret } = await startAuthenticator(ADA, EMAIL)
    const ran = justBefore('select "id" from "users"', async () => {
      await db.update(authenticatorApps).set({ pendingSince: sql`now() - interval '1 hour'` })
      await startAuthenticator(ADA, EMAIL)
    })
    expect(await confirmAuthenticator(ADA, HERE, codeAt(secret, thisStep()))).toBeNull()
    expect(ran()).toBe(true)
    expect(await hasSecondStep(ADA)).toBe(false)
    expect(await recoveryCodesLeft(ADA)).toBe(0)
  })
})

describe('recovery codes', () => {
  it('count as written down once their owner says so with one of them', async () => {
    const { codes } = await addApp()
    expect(await recoveryCodesHeld(ADA)).toEqual({ left: 10, saved: false })
    expect(await markRecoveryCodesSaved(ADA, WRONG_CODE)).toBe(false)
    expect(await markRecoveryCodesSaved(BOB, codes![0]!)).toBe(false)
    expect((await recoveryCodesHeld(ADA)).saved).toBe(false)
    expect(await markRecoveryCodesSaved(ADA, codes![0]!)).toBe(true)
    expect((await recoveryCodesHeld(ADA)).saved).toBe(true)

    await replaceRecoveryCodes(ADA)
    expect((await recoveryCodesHeld(ADA)).saved).toBe(false)
    expect(await markRecoveryCodesSaved(ADA, codes![0]!)).toBe(false)
  })

  it('are stored only as hashes, each good once', async () => {
    const { codes } = await addApp()
    await forgetPassed()
    const rows = JSON.stringify(await db.select().from(recoveryCodes))
    for (const code of codes!) {
      expect(rows).not.toContain(code)
      expect(rows).not.toContain(code.replaceAll('-', ''))
    }
    const typed = ` ${codes![0]!.toLowerCase().replaceAll('-', ' ')} `
    const answers = await Promise.all([
      spendRecoveryCode(ADA, HERE, typed),
      spendRecoveryCode(ADA, THERE, typed),
    ])
    expect(answers.filter(Boolean)).toHaveLength(1)
    expect(await passed()).toHaveLength(1)
    expect(await recoveryCodesLeft(ADA)).toBe(9)
  })

  it('open only their owner’s session', async () => {
    const { codes } = await addApp()
    expect(await spendRecoveryCode(BOB, BOBS, codes![0]!)).toBe(false)
    expect(await spendRecoveryCode(ADA, HERE, WRONG_CODE)).toBe(false)
    expect(await spendRecoveryCode(ADA, HERE, 'no code')).toBe(false)
    expect(await recoveryCodesLeft(ADA)).toBe(10)
  })

  it('are made once for two ways added at the same moment', async () => {
    const { secret } = await startAuthenticator(ADA, EMAIL)
    const device = new SoftwarePasskey(SITE)
    const options = await startPasskeyRegistration(ADA, EMAIL)
    const added = await Promise.all([
      confirmAuthenticator(ADA, HERE, codeAt(secret, thisStep())),
      finishPasskeyRegistration(ADA, HERE, device.register(options!.challenge), null),
    ])
    expect(added.filter((answer) => answer?.recoveryCodes)).toHaveLength(1)
    expect(await recoveryCodesLeft(ADA)).toBe(10)
  })

  it('are all replaced by new ones', async () => {
    const { codes } = await addApp()
    const next = await replaceRecoveryCodes(ADA)
    expect(next).toHaveLength(10)
    expect(await recoveryCodesLeft(ADA)).toBe(10)
    expect(await spendRecoveryCode(ADA, HERE, codes![0]!)).toBe(false)
    expect(await spendRecoveryCode(ADA, HERE, next![0]!)).toBe(true)
  })

  it('are not made for someone with nothing to recover from', async () => {
    expect(await replaceRecoveryCodes(ADA)).toBeNull()
    expect(await recoveryCodesLeft(ADA)).toBe(0)
  })
})

describe('a passkey', () => {
  it('is kept, turns the second step on, and signs in', async () => {
    const { device, added } = await addPasskey()
    expect(added?.recoveryCodes).toHaveLength(10)
    expect(await passed()).toEqual([HERE])
    expect(await listPasskeys(ADA)).toMatchObject([{ name: 'Chrome', lastUsedAt: null }])
    expect(await listPasskeys(BOB)).toEqual([])

    const { challenge, allowCredentials } = await startPasskeySignIn()
    // The page of someone nobody knows yet names no passkey.
    expect(allowCredentials).toEqual([])
    expect(await finishPasskeySignIn(device.answer(challenge))).toMatchObject({ userId: ADA })
    expect((await listPasskeys(ADA))[0]!.lastUsedAt).toBeInstanceOf(Date)
  })

  it('passes the second step of its owner’s session', async () => {
    const { device } = await addPasskey(new SoftwarePasskey(SITE, false))
    await forgetPassed()
    const options = await startPasskeyCheck(ADA)
    expect(options?.allowCredentials).toMatchObject([{ id: device.id }])
    expect(await finishPasskeyCheck(ADA, THERE, device.answer(options!.challenge))).toBe(true)
    expect(await passed()).toEqual([THERE])
  })

  const WRONG: Readonly<Record<string, AnswerOptions>> = {
    'without a face, finger or PIN': { verified: false },
    'made for another site': { rpId: 'evil.example' },
    'made on another site': { origin: 'https://evil.example' },
  }

  it.each(Object.entries(WRONG))('is refused %s', async (_, wrong) => {
    const fresh = new SoftwarePasskey(SITE)
    const register = await startPasskeyRegistration(ADA, EMAIL)
    const made = fresh.register(register!.challenge, wrong)
    expect(await finishPasskeyRegistration(ADA, HERE, made, null)).toBeNull()

    const { device } = await addPasskey()
    const signIn = await startPasskeySignIn()
    expect(await finishPasskeySignIn(device.answer(signIn.challenge, wrong))).toBeNull()
  })

  it('answers each challenge once, and only in the browser that asked', async () => {
    const { device } = await addPasskey()
    const { challenge } = await startPasskeySignIn()
    const cookies = new Map(jar)
    jar.clear()
    expect(await finishPasskeySignIn(device.answer(challenge))).toBeNull()

    for (const [name, value] of cookies) jar.set(name, value)
    expect(await finishPasskeySignIn(device.answer(challenge))).toMatchObject({ userId: ADA })
    // The same cookie again, as a copied request would send it.
    for (const [name, value] of cookies) jar.set(name, value)
    expect(await finishPasskeySignIn(device.answer(challenge))).toBeNull()
  })

  it('is refused a challenge that is too old, or was for something else', async () => {
    const { device } = await addPasskey()
    const old = await startPasskeySignIn()
    await db.update(passkeyChallenges).set({ expiresAt: sql`now() - interval '1 second'` })
    expect(await finishPasskeySignIn(device.answer(old.challenge))).toBeNull()

    const confirm = await startPasskeyCheck(ADA)
    // Asking again swept the expired one.
    expect(await db.select().from(passkeyChallenges)).toHaveLength(1)
    expect(await finishPasskeySignIn(device.answer(confirm!.challenge))).toBeNull()

    const signIn = await startPasskeySignIn()
    expect(await finishPasskeyCheck(ADA, THERE, device.answer(signIn.challenge))).toBe(false)
    const register = await startPasskeyRegistration(ADA, EMAIL)
    expect(await finishPasskeyCheck(ADA, THERE, device.answer(register!.challenge))).toBe(false)
    expect(await passed()).toEqual([HERE])
  })

  it('never passes for someone else', async () => {
    const { device } = await addPasskey()
    await db.insert(passkeys).values({
      userId: BOB,
      credentialId: 'b2Jz',
      publicKey: '',
      counter: 0,
      transports: [],
      name: '',
    })
    const options = await startPasskeyCheck(BOB)
    expect(await finishPasskeyCheck(BOB, BOBS, device.answer(options!.challenge))).toBe(false)
    expect(await finishPasskeyCheck(BOB, BOBS, device.answer('AAAA'))).toBe(false)
  })

  it('is refused when its use count goes back, as a copy’s would', async () => {
    const { device } = await addPasskey()
    device.counter = 5
    const first = await startPasskeySignIn()
    expect(await finishPasskeySignIn(device.answer(first.challenge))).toMatchObject({
      userId: ADA,
    })
    device.counter = 1
    const second = await startPasskeySignIn()
    expect(await finishPasskeySignIn(device.answer(second.challenge))).toBeNull()
  })

  it('is taken once when two answers with the same use count race', async () => {
    const { device } = await addPasskey()
    device.counter = 5
    const { challenge } = await startPasskeySignIn()
    const ran = justBefore('update "passkeys"', () => db.update(passkeys).set({ counter: 6 }))
    expect(await finishPasskeySignIn(device.answer(challenge))).toBeNull()
    expect(ran()).toBe(true)
  })

  it('is refused when it names another owner', async () => {
    const { device } = await addPasskey()
    device.owner = BOB
    const { challenge } = await startPasskeySignIn()
    expect(await finishPasskeySignIn(device.answer(challenge))).toBeNull()
  })

  it('is refused once it was removed, up to the write that records its use', async () => {
    const { device } = await addPasskey()
    const { challenge } = await startPasskeySignIn()
    const ran = justBefore('update "passkeys"', () => db.delete(passkeys))
    expect(await finishPasskeySignIn(device.answer(challenge))).toBeNull()
    expect(ran()).toBe(true)
    const again = await startPasskeySignIn()
    expect(await finishPasskeySignIn(device.answer(again.challenge))).toBeNull()
  })

  it('belongs to the first account it was added to', async () => {
    const { device } = await addPasskey()
    const options = await startPasskeyRegistration(BOB, 'bob@example.test')
    const copy = device.register(options!.challenge)
    expect(await finishPasskeyRegistration(BOB, BOBS, copy, null)).toBeNull()
    expect(await hasSecondStep(BOB)).toBe(false)
    expect(await recoveryCodesLeft(BOB)).toBe(0)
  })

  it('is asked of nobody who has none, and added to nobody who has too many', async () => {
    expect(await startPasskeyCheck(ADA)).toBeNull()
    await db.insert(passkeys).values(
      Array.from({ length: MAX_PASSKEYS }, (_, index) => ({
        userId: ADA,
        credentialId: `credential-${index}`,
        publicKey: '',
        counter: 0,
        transports: [],
        name: '',
      })),
    )
    expect(await startPasskeyRegistration(ADA, EMAIL)).toBeNull()
  })

  it('stays under the most there can be when two are added at once', async () => {
    const options = await startPasskeyRegistration(ADA, EMAIL)
    const answer = new SoftwarePasskey(SITE).register(options!.challenge)
    const full = Array.from({ length: MAX_PASSKEYS }, (_, index) => ({
      userId: ADA,
      credentialId: `credential-${index}`,
      publicKey: '',
      counter: 0,
      transports: [],
      name: '',
    }))
    await db.update(authSessions).set({ mfaPassedAt: new Date() })
    await db.insert(passkeys).values(full)
    expect(await finishPasskeyRegistration(ADA, HERE, answer, null)).toBeNull()
    expect(await db.select().from(passkeys)).toHaveLength(MAX_PASSKEYS)
  })
})

describe('adding from a session that still owes the second step', () => {
  // Both were read while nothing was set up; the first one there wins.
  it('is refused for a passkey, once another device has added an app', async () => {
    const options = await startPasskeyRegistration(ADA, EMAIL)
    await addApp()
    const answer = new SoftwarePasskey(SITE).register(options!.challenge)
    expect(await finishPasskeyRegistration(ADA, THERE, answer, null)).toBeNull()
    expect(await listPasskeys(ADA)).toEqual([])
    expect(await passed()).toEqual([HERE])
  })

  it('is refused for an app, once another device has added a passkey', async () => {
    const { secret } = await startAuthenticator(ADA, EMAIL)
    await addPasskey()
    expect(await confirmAuthenticator(ADA, THERE, codeAt(secret, thisStep()))).toBeNull()
    expect(await authenticatorSince(ADA)).toBeNull()
    expect(await passed()).toEqual([HERE])
  })
})

describe('taking a second step away', () => {
  it('leaves the rest in place while another is left', async () => {
    await addApp()
    await addPasskey()
    expect(await removeAuthenticator(ADA)).toBe(true)
    expect(await hasSecondStep(ADA)).toBe(true)
    expect(await recoveryCodesLeft(ADA)).toBe(10)
    expect(await passed()).toEqual([HERE])
  })

  it('takes the recovery codes and every mark with the last one, and leaves the sign-in', async () => {
    await addPasskey()
    const id = (await listPasskeys(ADA))[0]!.id
    expect(await removePasskey(BOB, id)).toBe(false)
    expect(await removePasskey(ADA, id)).toBe(true)
    expect(await hasSecondStep(ADA)).toBe(false)
    expect(await recoveryCodesLeft(ADA)).toBe(0)
    expect(await passed()).toEqual([])
    // Google is still a way in: the last one cannot be removed from here.
    expect(await db.select().from(accounts).where(eq(accounts.userId, ADA))).toHaveLength(1)
    expect(await signedInDevices(ADA)).toHaveLength(2)
  })

  it('counts both when two go at the same moment', async () => {
    await addApp()
    await addPasskey()
    const id = (await listPasskeys(ADA))[0]!.id
    expect(await Promise.all([removeAuthenticator(ADA), removePasskey(ADA, id)])).toEqual([
      true,
      true,
    ])
    expect(await recoveryCodesLeft(ADA)).toBe(0)
    expect(await passed()).toEqual([])
  })
})

describe('signed-in devices', () => {
  it('are the person’s own open sessions, without their tokens', async () => {
    await db
      .update(authSessions)
      .set({ createdAt: new Date(Date.now() - DAY_MS) })
      .where(eq(authSessions.id, THERE))
    const devices = await signedInDevices(ADA)
    expect(devices).toEqual([
      { id: HERE, label: 'Chrome on Mac', signedInAt: expect.any(Date), passedAt: null },
      { id: THERE, label: null, signedInAt: expect.any(Date), passedAt: null },
    ])
    await db.update(authSessions).set({ expiresAt: new Date(Date.now() - 1000) })
    expect(await signedInDevices(ADA)).toEqual([])
  })

  it('are signed out one by one or all at once, never someone else’s', async () => {
    expect(await signOutDevice(ADA, BOBS)).toBe(false)
    expect(await signOutDevice(ADA, THERE)).toBe(true)
    expect(await signedInDevices(ADA)).toHaveLength(1)
    await signOutEverywhere(ADA)
    expect(await signedInDevices(ADA)).toEqual([])
    expect(await signedInDevices(BOB)).toHaveLength(1)
  })
})
