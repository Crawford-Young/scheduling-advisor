import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Signing in with a code sent by email, on a real Postgres and through the
// engine as the app builds it (docs/agents/auth-and-google.md).

vi.mock('server-only', () => ({}))

import { eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import pino from 'pino'
import { db } from '@/db'
import { accounts, authSessions, authenticatorApps, signInCodes, users } from '@/db/schema'
import { createAuthEngine, type AuthEngine } from '@/server/auth/engine'
import { createAuthPool } from '@/server/auth/pool'
import { issueSignInCode, spendSignInCode, withdrawSignInCode } from '@/server/auth/sign-in-code'
import { resetNeedsGoogle } from '@/server/mfa/reset'
import { stepOwed } from '@/server/mfa/state'
import { resetDatabase } from '../e2e/support/database'
import { E2E_PG_URL } from '../e2e/support/e2e-config'
import { Browser } from './support/google-sign-in'

const ADA = 'ada@example.test'
const OWNER = '93000000-0000-4000-8000-000000000691'
const OTHER = '93000000-0000-4000-8000-000000000692'
const TRIES = 5
const TEN_MINUTES_MS = 600_000
const MINUTE_MS = 60_000

const lines: string[] = []
const log = pino({ level: 'debug' }, { write: (line: string) => void lines.push(line) })
const printed = vi.spyOn(console, 'error')

let pool: Pool
let engine: AuthEngine

beforeAll(async () => {
  await resetDatabase()
  pool = createAuthPool(E2E_PG_URL!)
  engine = createAuthEngine(pool, log)
})

afterAll(async () => {
  await pool.end()
})

beforeEach(async () => {
  lines.length = 0
  printed.mockReset().mockImplementation(() => undefined)
  await db.delete(users)
  await db.delete(signInCodes)
})

afterEach(async () => {
  await db.execute(sql`ALTER TABLE users DROP CONSTRAINT IF EXISTS nobody_new`)
})

const readCodes = () => db.select().from(signInCodes)
const readUsers = () => db.select().from(users)
const readSessions = () => db.select().from(authSessions)
const wrongFor = (code: string): string => (code === '000000' ? '000001' : '000000')
const holds = (fields: Partial<typeof users.$inferInsert> = {}) =>
  db.insert(users).values({ id: OWNER, email: ADA, emailIsVerified: true, ...fields })

describe('a code', () => {
  it('is kept as a hash for ten minutes, with nothing that says whose it is', async () => {
    const { id, code } = await issueSignInCode(ADA)
    const [row, ...others] = await readCodes()
    expect(others).toEqual([])
    expect(row).toMatchObject({ id, triesLeft: TRIES })
    const left = row!.expiresAt.getTime() - Date.now()
    expect(left).toBeGreaterThan(TEN_MINUTES_MS - MINUTE_MS)
    expect(left).toBeLessThanOrEqual(TEN_MINUTES_MS)
    expect(row!.codeHash).toMatch(/^[0-9a-f]{64}$/)
    expect(row!.codeHash).not.toContain(code)
    expect(JSON.stringify(row)).not.toContain('ada')
  })

  it('is good once, for one of two that type it at the same moment', async () => {
    const { id, code } = await issueSignInCode(ADA)
    const both = [1, 2].map(() => spendSignInCode({ id, email: ADA }, code))
    expect((await Promise.all(both)).sort()).toEqual([false, true])
    expect(await spendSignInCode({ id, email: ADA }, code)).toBe(false)
    expect(await readCodes()).toEqual([])
  })

  it('does nothing in another browser, which asked for one of its own', async () => {
    const [here, there] = [await issueSignInCode(ADA), await issueSignInCode(ADA)]
    const typed = here.code === there.code ? wrongFor(here.code) : here.code
    expect(await spendSignInCode({ id: there.id, email: ADA }, typed)).toBe(false)
    expect(await spendSignInCode({ id: here.id, email: ADA }, here.code)).toBe(true)
  })

  it('is refused at the sixth try, right or not', async () => {
    const { id, code } = await issueSignInCode(ADA)
    for (let tried = 0; tried < TRIES; tried += 1) {
      expect(await spendSignInCode({ id, email: ADA }, wrongFor(code))).toBe(false)
    }
    expect(await spendSignInCode({ id, email: ADA }, code)).toBe(false)
  })

  it('still works at the fifth try', async () => {
    const { id, code } = await issueSignInCode(ADA)
    for (let tried = 1; tried < TRIES; tried += 1) {
      await spendSignInCode({ id, email: ADA }, wrongFor(code))
    }
    expect(await spendSignInCode({ id, email: ADA }, code)).toBe(true)
  })

  it('ends when its time is up, and the next one asked for clears it away', async () => {
    const old = await issueSignInCode(ADA)
    const running = await issueSignInCode(ADA)
    await db
      .update(signInCodes)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(signInCodes.id, old.id))
    expect(await spendSignInCode({ id: old.id, email: ADA }, old.code)).toBe(false)
    const next = await issueSignInCode('eve@example.test')
    const left = (await readCodes()).map(({ id }) => id).sort()
    expect(left).toEqual([running.id, next.id].sort())
  })

  it('is gone once it was taken back', async () => {
    const { id, code } = await issueSignInCode(ADA)
    await withdrawSignInCode(id)
    expect(await spendSignInCode({ id, email: ADA }, code)).toBe(false)
  })
})

describe('after the right code', () => {
  async function openFor(email: string): Promise<Browser | null> {
    const browser = new Browser()
    const setCookies = await engine.openEmailSession(browser.headers(), email)
    if (setCookies === null) return null
    browser.take(setCookies)
    return browser
  }
  const sessionOf = async (browser: Browser | null) =>
    (await engine.readSession(browser!.headers())).session!

  it('someone new gets an account with a username, and is signed in', async () => {
    const session = await sessionOf(await openFor(ADA))
    const [user, ...others] = await readUsers()
    expect(others).toEqual([])
    expect(user).toMatchObject({ email: ADA, emailIsVerified: true, name: null, image: null })
    expect(user!.username).toMatch(/^[a-z0-9_]+$/)
    expect(session).toMatchObject({ byEmailCode: true, mfaPassedAt: null, user: { id: user!.id } })
    expect(await stepOwed(session)).toBe('nothing')
    expect(await db.select().from(accounts)).toEqual([])
    expect([...lines, ...printed.mock.calls.flat().map(told)].join()).not.toMatch(/ada@/i)
  })

  it('the holder of the address is signed in, in whatever letter case it is stored', async () => {
    await holds({ email: 'Ada@Example.test' })
    const session = await sessionOf(await openFor(ADA))
    expect(session.user.id).toBe(OWNER)
    expect(await readUsers()).toHaveLength(1)
  })

  it('a second step is still owed', async () => {
    await holds()
    await db.insert(authenticatorApps).values({
      userId: OWNER,
      secret: 'v1:not-read-here',
      confirmedAt: new Date(),
    })
    expect(await stepOwed(await sessionOf(await openFor(ADA)))).toBe('pass')
  })

  it('an account whose address nobody vouched for is left as it was', async () => {
    await holds({ emailIsVerified: false })
    const before = await readUsers()
    expect(await openFor(ADA)).toBeNull()
    expect(await readUsers()).toEqual(before)
    expect(await readSessions()).toEqual([])
  })

  it('two accounts on one address are both left alone', async () => {
    await holds()
    await holds({ id: OTHER, email: 'Ada@example.test' })
    expect(await openFor(ADA)).toBeNull()
    expect(await readUsers()).toHaveLength(2)
    expect(await readSessions()).toEqual([])
  })

  it('two browsers at once get one account, and both are signed in to it', async () => {
    const both = await Promise.all([openFor(ADA), openFor(ADA)])
    const [user, ...others] = await readUsers()
    expect(others).toEqual([])
    for (const browser of both) expect((await sessionOf(browser)).user.id).toBe(user!.id)
    expect(user!.username).not.toBeNull()
  })

  it('has no address of its own on the engine’s router', async () => {
    const answer = await engine.handleCallback(
      new Request('http://localhost:3000/api/auth/open-email-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: ADA }),
      }),
    )
    expect(answer.status).toBe(404)
    expect(await readUsers()).toEqual([])
  })

  it('never writes the address to a log or an error, even when the account cannot be made', async () => {
    await db.execute(sql`ALTER TABLE users ADD CONSTRAINT nobody_new CHECK (false) NOT VALID`)
    const failure = await openFor(ADA).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(printed).toHaveBeenCalled()
    const said = [...lines, ...printed.mock.calls.flat().map(told), told(failure)].join('\n')
    expect(said).not.toMatch(/ada@example/i)
    expect(await readSessions()).toEqual([])
  })

  const told = (value: unknown): string =>
    value instanceof Error
      ? [value.message, value.stack, JSON.stringify(value), told(value.cause)].join('\n')
      : String(value)
})

describe('a reset asked for by a session an emailed code opened', () => {
  const user = { id: OWNER } as Parameters<typeof resetNeedsGoogle>[0]['user']
  const google = {
    userId: OWNER,
    type: 'oidc',
    provider: 'google',
    providerAccountId: 'google-ada',
  }

  it('needs Google when this account signs in with it, and not for someone else’s', async () => {
    await holds()
    await holds({ id: OTHER, email: 'eve@example.test' })
    await db.insert(accounts).values({ ...google, userId: OTHER })
    expect(await resetNeedsGoogle({ user, byEmailCode: true })).toBe(false)
    await db.insert(accounts).values({ ...google, providerAccountId: 'google-owner' })
    expect(await resetNeedsGoogle({ user, byEmailCode: true })).toBe(true)
    expect(await resetNeedsGoogle({ user, byEmailCode: false })).toBe(false)
  })
})
