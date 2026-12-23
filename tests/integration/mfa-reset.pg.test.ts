import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The reset on a real Postgres (docs/agents/mfa.md): when it opens, who can
// cancel it, and that finishing takes everything of one person's and nothing of
// anyone else's. Time passes by moving the stored times back.

vi.mock('server-only', () => ({}))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  accounts,
  authSessions,
  authenticatorApps,
  connections,
  emailCodes,
  mfaResets,
  oauthClients,
  oauthGrants,
  passkeys,
  pushSubscriptions,
  recoveryCodes,
  users,
} from '@/db/schema'
import {
  checkEmailCode,
  issueEmailCode,
  withdrawEmailCode,
  type EmailCodeFor,
} from '@/server/mfa/email-code'
import {
  cancelBySigningIn,
  cancelFromDevice,
  cancelWithToken,
  dropUnstartedReset,
  finishReset,
  openResetOf,
  prepareReset,
  startReset,
  type FinishedReset,
} from '@/server/mfa/reset'
import { addSecondStep, bare, passEmail, replaceRecoveryCodes } from '@/server/mfa/statements'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, recordSql, restoreFetch } from './support/race'

const ADA = 'ada'
const BOB = 'bob'
const HERE = 'ada-here'
const THERE = 'ada-there'
const BOBS = 'bob-here'
const HOUR_MS = 3_600_000
const WAIT_HOURS = 72
const LIFE_HOURS = 240
const EMAIL_SCOPES = 'openid email profile'
const CALENDAR = 'https://www.googleapis.com/auth/calendar.events'
const START: EmailCodeFor = { userId: ADA, sessionId: HERE, purpose: 'reset-start' }
const FINISH: EmailCodeFor = { userId: ADA, sessionId: HERE, purpose: 'reset-finish' }

const wrongFor = (code: string): string => (code === '000000' ? '000001' : '000000')

beforeAll(resetDatabase)

beforeEach(async () => {
  await db.delete(users)
  await db.delete(oauthClients)
  await db.insert(users).values([
    { id: ADA, email: 'ada@example.test' },
    { id: BOB, email: 'bob@example.test' },
  ])
  const expiresAt = new Date(Date.now() + LIFE_HOURS * HOUR_MS)
  await db.insert(authSessions).values([
    { id: HERE, token: 'token-here', userId: ADA, expiresAt },
    { id: THERE, token: 'token-there', userId: ADA, expiresAt },
    { id: BOBS, token: 'token-bob', userId: BOB, expiresAt },
  ])
})

afterEach(restoreFetch)

async function rightCode(asked: EmailCodeFor) {
  const { code } = await issueEmailCode(asked)
  const spent = await checkEmailCode(asked, code)
  expect(spent).not.toBeNull()
  return spent!
}

async function begin(token = 'cancel-token'): Promise<string> {
  const id = await prepareReset(ADA, await rightCode(START), token)
  expect(await startReset(id!)).not.toBeNull()
  return id!
}

/** Everything about Ada's resets happened `hours` earlier. */
async function hoursPass(hours: number): Promise<void> {
  const ago = sql`make_interval(hours => ${hours}::int)`
  await db.update(mfaResets).set({
    createdAt: sql`${mfaResets.createdAt} - ${ago}`,
    startedAt: sql`${mfaResets.startedAt} - ${ago}`,
    closedAt: sql`${mfaResets.closedAt} - ${ago}`,
  })
}

async function passedAgo(sessionId: string, minutes: number): Promise<void> {
  await db
    .update(authSessions)
    .set({ mfaPassedAt: sql`now() - make_interval(mins => ${minutes}::int)` })
    .where(eq(authSessions.id, sessionId))
}

/** A passkey added from one of Ada's sessions. */
const addPasskeyFrom = (sessionId: string) =>
  addSecondStep(
    ADA,
    sessionId,
    (mayAdd) => sql`(insert into ${passkeys} (${bare(passkeys.userId)},
      ${bare(passkeys.credentialId)}, ${bare(passkeys.publicKey)}, ${bare(passkeys.counter)},
      ${bare(passkeys.transports)}, ${bare(passkeys.name)})
      select ${ADA}, 'late', 'key', 0, '{}', 'Late' where ${mayAdd} returning user_id)`,
  )

const mustSetUp = async (): Promise<boolean> =>
  (await db.select().from(users).where(eq(users.id, ADA)))[0]!.mustSetUpMfa

const outcomes = async () =>
  (await db.select().from(mfaResets).orderBy(mfaResets.createdAt)).map((row) => row.outcome)

describe('an emailed code', () => {
  it('is six digits, kept only as a keyed hash', async () => {
    const { code } = await issueEmailCode(START)
    expect(code).toMatch(/^\d{6}$/)
    const [row] = await db.select().from(emailCodes)
    expect(JSON.stringify(row)).not.toContain(code)
  })

  it('is taken once, with spaces or without', async () => {
    const { code } = await issueEmailCode(START)
    const spent = await checkEmailCode(START, ` ${code.slice(0, 3)} ${code.slice(3)} `)
    expect(await prepareReset(ADA, spent!, 'one')).not.toBeNull()
    expect(await checkEmailCode(START, code)).toBeNull()
  })

  it('is good only for the session, the person and the purpose it was asked for', async () => {
    const { code } = await issueEmailCode(START)
    expect(await checkEmailCode({ ...START, sessionId: THERE }, code)).toBeNull()
    expect(await checkEmailCode({ ...START, userId: BOB }, code)).toBeNull()
    expect(await checkEmailCode(FINISH, code)).toBeNull()
    expect(await checkEmailCode(START, code)).not.toBeNull()
  })

  it('takes five tries, then not even the right one', async () => {
    const { code } = await issueEmailCode(START)
    for (let tries = 0; tries < 5; tries += 1) {
      expect(await checkEmailCode(START, wrongFor(code))).toBeNull()
    }
    expect(await checkEmailCode(START, code)).toBeNull()
  })

  it('does not count a text that is no code as a try', async () => {
    const { code } = await issueEmailCode(START)
    for (let tries = 0; tries < 6; tries += 1) {
      expect(await checkEmailCode(START, 'not a code')).toBeNull()
    }
    expect(await checkEmailCode(START, code)).not.toBeNull()
  })

  it('ends after ten minutes', async () => {
    const { code } = await issueEmailCode(START)
    const [row] = await db.select().from(emailCodes)
    const minutesLeft = (row!.expiresAt.getTime() - Date.now()) / 60_000
    expect(minutesLeft).toBeGreaterThan(9)
    expect(minutesLeft).toBeLessThanOrEqual(10)
    await db.update(emailCodes).set({ expiresAt: sql`now()` })
    expect(await checkEmailCode(START, code)).toBeNull()
  })

  it('replaces the one before it, with tries of its own', async () => {
    const first = await issueEmailCode(START)
    await checkEmailCode(START, wrongFor(first.code))
    const second = await issueEmailCode(START)
    const rows = await db.select().from(emailCodes)
    expect(rows.map(({ id, triesLeft }) => ({ id, triesLeft }))).toEqual([
      { id: second.id, triesLeft: 5 },
    ])
    // Taking back the first one's email leaves the second alone.
    await withdrawEmailCode(first.id)
    expect(await checkEmailCode(START, second.code)).not.toBeNull()
    await withdrawEmailCode(second.id)
    expect(await db.select().from(emailCodes)).toEqual([])
  })

  it('opens one reset when typed twice at once', async () => {
    const { code } = await issueEmailCode(START)
    const both = [await checkEmailCode(START, code), await checkEmailCode(START, code)]
    const opened = await Promise.all(both.map((spent, i) => prepareReset(ADA, spent!, `t${i}`)))
    expect(opened.filter((id) => id !== null)).toHaveLength(1)
  })
})

describe('starting a reset', () => {
  it('counts from the warning, not from the code', async () => {
    const id = await prepareReset(ADA, await rightCode(START), 'cancel-token')
    expect(await openResetOf(ADA)).toBeNull()

    const started = await startReset(id!)
    expect(await openResetOf(ADA)).toEqual(started)
    const wait = started!.readyAt.getTime() - Date.now()
    expect(wait).toBeGreaterThan((WAIT_HOURS - 1) * HOUR_MS)
    expect(wait).toBeLessThanOrEqual(WAIT_HOURS * HOUR_MS + 5_000)
    expect(started!.lapsesAt.getTime() - started!.readyAt.getTime()).toBe(7 * 24 * HOUR_MS)
    expect(await openResetOf(BOB)).toBeNull()
  })

  it('leaves nothing when the warning could not be sent', async () => {
    const id = await prepareReset(ADA, await rightCode(START), 'cancel-token')
    await dropUnstartedReset(id!)
    expect(await db.select().from(mfaResets)).toEqual([])
  })

  it('never drops one that did start', async () => {
    const id = await begin()
    await dropUnstartedReset(id)
    expect(await openResetOf(ADA)).not.toBeNull()
  })

  it('does not start once the emailed link cancelled it', async () => {
    const id = await prepareReset(ADA, await rightCode(START), 'cancel-token')
    expect(await cancelWithToken('cancel-token')).toEqual({ id, userId: ADA })
    expect(await startReset(id!)).toBeNull()
    expect(await openResetOf(ADA)).toBeNull()
  })

  it('has one open at a time, and does not restart the wait', async () => {
    await begin()
    const before = await openResetOf(ADA)
    expect(await prepareReset(ADA, await rightCode(START), 'another')).toBeNull()
    expect(await openResetOf(ADA)).toEqual(before)
  })

  it('makes room for a new one after one that lapsed, or never started', async () => {
    await begin('first')
    await hoursPass(LIFE_HOURS)
    expect(await openResetOf(ADA)).toBeNull()
    await prepareReset(ADA, await rightCode(START), 'second')
    await db
      .update(mfaResets)
      .set({ createdAt: sql`now() - interval '6 minutes'` })
      .where(sql`${mfaResets.outcome} is null`)
    await begin('third')
    expect(await outcomes()).toEqual(['lapsed', null])
  })

  it('stores no cancel secret', async () => {
    await begin('cancel-token')
    expect(JSON.stringify(await db.select().from(mfaResets))).not.toContain('cancel-token')
  })
})

describe('cancelling', () => {
  it('takes a second step passed on that device in the last 15 minutes', async () => {
    await begin()
    expect(await cancelFromDevice(ADA, HERE)).toBeNull()
    await passedAgo(HERE, 16)
    expect(await cancelFromDevice(ADA, HERE)).toBeNull()
    await passedAgo(BOBS, 1)
    expect(await cancelFromDevice(BOB, BOBS)).toBeNull()
    expect(await cancelFromDevice(ADA, BOBS)).toBeNull()
    await passedAgo(THERE, 14)
    expect(await cancelFromDevice(ADA, THERE)).toEqual(expect.any(String))
    expect(await openResetOf(ADA)).toBeNull()
    expect(await cancelFromDevice(ADA, THERE)).toBeNull()
  })

  it('takes nothing but the secret from the email, once', async () => {
    const id = await begin()
    expect(await cancelWithToken('another-token')).toBeNull()
    expect(await cancelWithToken('cancel-token')).toEqual({ id, userId: ADA })
    expect(await cancelWithToken('cancel-token')).toBeNull()
    expect(await outcomes()).toEqual(['email-cancelled'])
  })

  it('leaves only the emailed link after three cancels from devices', async () => {
    await passedAgo(HERE, 1)
    for (let cancels = 0; cancels < 3; cancels += 1) {
      await begin(`device-${cancels}`)
      expect(await cancelFromDevice(ADA, HERE)).toEqual(expect.any(String))
    }
    await begin('locked')
    expect((await openResetOf(ADA))!.deviceCancelAllowed).toBe(false)
    expect(await cancelFromDevice(ADA, HERE)).toBeNull()
    expect(await cancelWithToken('locked')).not.toBeNull()

    // A reset's whole life later, devices can cancel again.
    await hoursPass(LIFE_HOURS)
    await begin('later')
    expect((await openResetOf(ADA))!.deviceCancelAllowed).toBe(true)
  })

  it('stays locked for the whole reset, however old the cancels get', async () => {
    await passedAgo(HERE, 1)
    for (let cancels = 0; cancels < 3; cancels += 1) {
      await begin(`device-${cancels}`)
      await cancelFromDevice(ADA, HERE)
    }
    await hoursPass(LIFE_HOURS - 1)
    await begin('locked')
    await hoursPass(2)
    await passedAgo(HERE, 1)
    expect(await cancelFromDevice(ADA, HERE)).toBeNull()
  })

  it('is always cancelled by signing in with the second step, which counts for nothing', async () => {
    for (let cancels = 0; cancels < 4; cancels += 1) {
      const id = await begin(`signing-in-${cancels}`)
      expect((await openResetOf(ADA))!.deviceCancelAllowed).toBe(true)
      expect(await cancelBySigningIn(BOB)).toBeNull()
      expect(await cancelBySigningIn(ADA)).toBe(id)
    }
    expect(new Set(await outcomes())).toEqual(new Set(['sign-in-cancelled']))

    await passedAgo(HERE, 1)
    for (let cancels = 0; cancels < 3; cancels += 1) {
      await begin(`device-${cancels}`)
      await cancelFromDevice(ADA, HERE)
    }
    const locked = await begin('locked')
    expect((await openResetOf(ADA))!.deviceCancelAllowed).toBe(false)
    expect(await cancelBySigningIn(ADA)).toBe(locked)
  })

  it('does not count cancels made with the emailed link', async () => {
    for (let cancels = 0; cancels < 3; cancels += 1) {
      await begin(`link-${cancels}`)
      await cancelWithToken(`link-${cancels}`)
    }
    await begin()
    expect((await openResetOf(ADA))!.deviceCancelAllowed).toBe(true)
  })
})

/** Both people, with one of everything a reset takes. */
async function giveEverything(): Promise<void> {
  await db.insert(oauthClients).values({
    id: 'client',
    kind: 'dcr',
    clientName: 'An app',
    redirectUris: ['https://app.example.test/callback'],
  })
  for (const id of [ADA, BOB]) {
    await db.insert(accounts).values({
      userId: id,
      type: 'oidc',
      provider: 'google',
      providerAccountId: `google-${id}`,
      access_token: 'access',
      refresh_token: `sign-in-token-${id}`,
      expires_at: 1,
      scope: `${EMAIL_SCOPES} ${CALENDAR}`,
    })
    await db.insert(connections).values([
      {
        userId: id,
        provider: 'google',
        providerAccountId: `calendar-${id}`,
        refreshToken: `v1:calendar-${id}`,
        scopes: CALENDAR,
        status: 'active',
      },
    ])
    await db.insert(passkeys).values({
      userId: id,
      credentialId: `passkey-${id}`,
      publicKey: 'key',
      counter: 0,
      transports: [],
      name: 'Chrome',
    })
    await db
      .insert(authenticatorApps)
      .values({ userId: id, secret: 'secret', confirmedAt: new Date() })
    await replaceRecoveryCodes(id)
    await db.insert(oauthGrants).values({
      userId: id,
      clientId: 'client',
      clientNameSnapshot: 'An app',
      redirectHost: 'app.example.test',
      scopes: [],
    })
    await db
      .insert(pushSubscriptions)
      .values({ userId: id, endpoint: `https://push.example.test/${id}`, p256dh: 'p', auth: 'a' })
  }
}

/** How many rows of each kind someone has. */
async function held(userId: string): Promise<Readonly<Record<string, number>>> {
  const tables = {
    passkeys,
    authenticatorApps,
    recoveryCodes,
    authSessions,
    connections,
    oauthGrants,
    pushSubscriptions,
    accounts,
  }
  const counts = await Promise.all(
    Object.entries(tables).map(async ([name, table]) => [
      name,
      await db.$count(table, eq(table.userId, userId)),
    ]),
  )
  return Object.fromEntries(counts) as Record<string, number>
}

const ALL_OF_BOBS = {
  passkeys: 1,
  authenticatorApps: 1,
  recoveryCodes: 10,
  authSessions: 1,
  connections: 1,
  oauthGrants: 1,
  pushSubscriptions: 1,
  accounts: 1,
}
const ALL_OF_ADAS = { ...ALL_OF_BOBS, authSessions: 2 }

describe('finishing a reset', () => {
  beforeEach(giveEverything)
  const finish = async (): Promise<FinishedReset | null> =>
    finishReset(ADA, await rightCode(FINISH))

  it('takes every second step, device, calendar and app, and only hers', async () => {
    const id = await begin()
    await hoursPass(WAIT_HOURS)
    expect(await finish()).toEqual({
      id,
      forgotten: [
        { account: 'google-ada', token: 'sign-in-token-ada' },
        { account: 'calendar-ada', token: 'v1:calendar-ada' },
      ],
    })
    expect(await held(ADA)).toEqual({
      passkeys: 0,
      authenticatorApps: 0,
      recoveryCodes: 0,
      authSessions: 0,
      connections: 0,
      oauthGrants: 0,
      pushSubscriptions: 0,
      accounts: 1,
    })
    expect(await held(BOB)).toEqual(ALL_OF_BOBS)
    expect(await outcomes()).toEqual(['finished'])
    const flags = await db
      .select({ id: users.id, mustSetUp: users.mustSetUpMfa })
      .from(users)
      .orderBy(users.id)
    expect(flags).toEqual([
      { id: ADA, mustSetUp: true },
      { id: BOB, mustSetUp: false },
    ])
  })

  it('keeps the sign-in, without its calendar', async () => {
    await begin()
    await hoursPass(WAIT_HOURS)
    await finish()
    const [mine] = await db.select().from(accounts).where(eq(accounts.userId, ADA))
    expect(mine).toMatchObject({
      providerAccountId: 'google-ada',
      access_token: null,
      refresh_token: null,
      expires_at: null,
      scope: EMAIL_SCOPES,
    })
    const [his] = await db.select().from(accounts).where(eq(accounts.userId, BOB))
    expect(his).toMatchObject({ access_token: 'access', scope: `${EMAIL_SCOPES} ${CALENDAR}` })
  })

  it('copes with a sign-in row that never had a scope or a token', async () => {
    await db.update(accounts).set({ scope: null, refresh_token: null })
    await begin()
    await hoursPass(WAIT_HOURS)
    const finished = await finish()
    expect(finished!.forgotten).toEqual([{ account: 'calendar-ada', token: 'v1:calendar-ada' }])
    const [mine] = await db.select().from(accounts).where(eq(accounts.userId, ADA))
    expect(mine!.scope).toBe('')
  })

  it.each([
    ['before the wait is over', WAIT_HOURS - 1],
    ['after it lapsed', LIFE_HOURS],
  ])('does nothing %s', async (_, hours) => {
    await begin()
    await hoursPass(hours)
    expect(await finish()).toBeNull()
    expect(await held(ADA)).toEqual(ALL_OF_ADAS)
  })

  it('does nothing without a reset, or for someone else', async () => {
    expect(await finish()).toBeNull()
    await begin()
    await hoursPass(WAIT_HOURS)
    expect(await finishReset(BOB, await rightCode(FINISH))).toBeNull()
    expect(await held(ADA)).toEqual(ALL_OF_ADAS)
    expect(await held(BOB)).toEqual(ALL_OF_BOBS)
  })

  it('loses to a cancel that lands first', async () => {
    await begin()
    await hoursPass(WAIT_HOURS)
    const spent = await rightCode(FINISH)
    const cancelled = justBefore('select', () => cancelWithToken('cancel-token'))
    expect(await finishReset(ADA, spent)).toBeNull()
    expect(cancelled()).toBe(true)
    expect(await held(ADA)).toEqual(ALL_OF_ADAS)
  })

  it('does nothing with a code that was spent meanwhile', async () => {
    await begin()
    await hoursPass(WAIT_HOURS)
    const spent = await rightCode(FINISH)
    await db.delete(emailCodes)
    expect(await finishReset(ADA, spent)).toBeNull()
    expect(await held(ADA)).toEqual(ALL_OF_ADAS)
  })

  it('holds the person and their sign-ins before it takes anything', async () => {
    const spent = await rightCode(FINISH)
    const sent = recordSql()
    await finishReset(ADA, spent)
    expect(sent).toHaveLength(3)
    expect(sent[0]).toMatch(/^select .* from "users" .* for update$/)
    expect(sent[1]).toMatch(/from "?accounts"? .*for update$/)
  })

  it('lets nothing in that was on its way in from a signed-out device', async () => {
    await begin()
    await hoursPass(WAIT_HOURS)
    await passedAgo(THERE, 1)
    const spent = await rightCode(FINISH)
    const finished = justBefore('select', () => finishReset(ADA, spent))
    expect(await addPasskeyFrom(THERE)).toBeNull()
    expect(finished()).toBe(true)
    expect(await held(ADA)).toMatchObject({ passkeys: 0, recoveryCodes: 0 })
    expect(await mustSetUp()).toBe(true)
  })

  it('is over once a new second step is set up, by whoever reads the account email', async () => {
    await begin()
    await hoursPass(WAIT_HOURS)
    await finish()
    const expiresAt = new Date(Date.now() + HOUR_MS)
    await db.insert(authSessions).values({ id: HERE, token: 'again', userId: ADA, expiresAt })
    // The sign-in alone cannot say whose second step it would be.
    expect(await addPasskeyFrom(HERE)).toBeNull()
    const asked = { userId: ADA, sessionId: HERE, purpose: 'set-up' } as const
    expect(await passEmail(await rightCode(asked), BOBS)).toBe(false)
    expect(await addPasskeyFrom(HERE)).toBeNull()
    expect(await passEmail(await rightCode(asked), HERE)).toBe(true)
    expect((await addPasskeyFrom(HERE))!.recoveryCodes).toHaveLength(10)
    expect(await mustSetUp()).toBe(false)
  })

  it('happens once when asked for twice', async () => {
    await begin()
    await hoursPass(WAIT_HOURS)
    const { code } = await issueEmailCode(FINISH)
    const both = [await checkEmailCode(FINISH, code), await checkEmailCode(FINISH, code)]
    const done = await Promise.all(both.map((spent) => finishReset(ADA, spent!)))
    expect(done.filter((finished) => finished !== null)).toHaveLength(1)
  })
})
